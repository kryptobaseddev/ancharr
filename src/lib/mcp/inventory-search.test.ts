import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	containerGroups,
	containerInventory,
	containerSearch,
} from "#/components/container-inventory-model";
import type { HubHost, HubService } from "#/components/hub-data";
import { downloadQueueRows, downloadSearch } from "#/components/media-model";
import type { Provider } from "#/lib/adapters/providers";
import {
	inventoryRows,
	inventorySearch,
	type SearchList,
	type SearchQuery,
	searchItem,
	searchRows,
} from "#/lib/inventory-search";
import {
	editKnowledge,
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testOrigin,
} from "#/lib/test-auth";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const hosts = [
	{
		id: "nas",
		name: "Media NAS",
		role: "NAS",
		ip: "192.0.2.42",
		aliasIps: ["100.64.0.42", "192.0.2.43"],
	},
	{
		id: "laptop",
		name: "Owner laptop",
		role: "Computer",
		ip: "192.0.2.50",
		status: "planned",
	},
	{ id: "router", name: "Edge router", role: "Router", ip: "192.0.2.1" },
];
const services = [
	{
		id: "plex",
		name: "Plex",
		category: "Media",
		host: "nas",
		ip: "192.0.2.42",
		port: 32400,
		url: "http://192.0.2.42:32400",
		container: "plex",
	},
	{
		id: "files",
		name: "Files",
		category: "Storage",
		host: "nas",
		ip: "192.0.2.42",
		port: 5000,
		url: "http://192.0.2.42:5000",
	},
];
const container = (
	name: string,
	state: string,
	port: number,
	extra: Record<string, string> = {},
) => ({
	id: `container:${name}`,
	name,
	kind: "container",
	status: state,
	labels: { state, ports: `${port}:${port}`, stack: "media", ...extra },
});

type Page = {
	list: string;
	totalItems: number;
	nextOffset: number | null;
	items: { id: string }[];
};
type Input = SearchQuery & { list: "inventory" | "containers" | "downloads" };

const transfer = (
	id: string,
	name: string,
	status: string,
	extra: { detail?: string; progress?: number } = {},
) => ({ id: `transfer:${id}`, name, kind: "transfer", status, ...extra });
/** Two download apps as their last confirmed checks left them. */
const downloaders = [
	{
		id: "sab",
		driver: "sabnzbd",
		name: "Main SABnzbd",
		items: [
			transfer("nzo-0", "Episode.0.1080p", "Downloading", {
				detail: "1.4 GB left",
				progress: 72,
			}),
			transfer("nzo-1", "Concert.2030.FLAC", "Paused", { progress: 35 }),
			transfer("nzo-2", "Episode.2.1080p", "Queued"),
			transfer("nzo-3", "Broken.Release", "Failed", {
				detail: "Unpack failed",
			}),
			transfer("nzo-4", "Episode.4.1080p", "Paused", { progress: 5 }),
		],
	},
	{
		id: "qbit",
		driver: "qbittorrent",
		name: "Attic qBittorrent",
		items: [
			transfer("aaa", "Linux.Image.2030", "Downloading", { progress: 12 }),
			transfer("bbb", "Old.Archive", "Stalled", { detail: "No peers" }),
			transfer("ccc", "Episode.9.720p", "Checking"),
		],
	},
];

/** A hub with a few saved records and one Docker reading; nothing leaves the process. */
async function setup() {
	vi.resetModules();
	stubAuth();
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.reject(new Error("network disabled"))),
	);
	const dir = mkdtempSync(join(tmpdir(), "ancharr-search-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const schema = await import("#/db/schema");
	const tools = await import("./tools");
	const kb = await import("#/lib/kb/engine.server");
	const { closePrimary } = await import("#/lib/kb/akb/runtime.server");
	const { handleKbRequest } = await import("#/lib/kb/http.server");
	const { handleProvidersRequest } = await import(
		"#/lib/adapters/registry.server"
	);
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const { runAsAssistant, runAsSignedInUser } = await import(
		"#/lib/audit-context.server"
	);
	onTestFinished(async () => {
		await closePrimary();
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await editKnowledge({ inventory: { hosts, services } });
	db.insert(schema.providers)
		.values({
			id: "dock",
			kind: "docker",
			driver: "docker",
			name: "Media Docker",
			baseUrl: "http://192.0.2.5:2375",
			configJson: JSON.stringify({
				reading: {
					ok: true,
					checkedAt: new Date().toISOString(),
					detail: "ok",
					items: [
						container("plex", "running", 32400, { image: "plexinc/pms" }),
						container("sonarr", "exited", 8989),
						container("radarr", "running", 7878, { health: "unhealthy" }),
						container("bazarr", "restarting", 6767),
					],
				},
			}),
		})
		.run();
	for (const { items, ...app } of downloaders)
		db.insert(schema.providers)
			.values({
				...app,
				kind: "media",
				baseUrl: `http://192.0.2.${app.id === "sab" ? 11 : 15}:8080`,
				configJson: JSON.stringify({
					reading: {
						ok: true,
						checkedAt: new Date().toISOString(),
						detail: "ok",
						items,
					},
				}),
			})
			.run();

	const get = (path: string, session = "member", headers?: Headers) =>
		handleKbRequest(
			new Request(`${testOrigin}/api/kb${path}`, {
				headers: headers ?? sessionHeaders(session),
			}),
		);
	/** The query string a REST caller writes for the same search. */
	const restPath = ({ list, search, filters, sort, limit, offset }: Input) => {
		const params = new URLSearchParams({ format: "search", list });
		if (search) params.set("q", search);
		for (const { field, op, value } of filters ?? [])
			params.append("filter", `${field}:${op}:${value}`);
		if (sort) params.set("sort", `${sort.field}:${sort.direction ?? "asc"}`);
		if (limit !== undefined) params.set("limit", String(limit));
		if (offset !== undefined) params.set("offset", String(offset));
		return `?${params}`;
	};
	const mcp = async (input: unknown, token: string = testMcpKeys.read) => {
		const headers = sessionHeaders("");
		headers.set("Authorization", `Bearer ${token}`);
		const response = await handleMcpRequest(
			new Request(`${testOrigin}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 7,
					method: "tools/call",
					params: { name: "inventory_search", arguments: input },
				}),
			}),
		);
		const body = await response.json();
		return { status: response.status, body };
	};
	const surfaces = {
		rest: async (input: Input): Promise<Page> =>
			(await get(restPath(input))).json(),
		mcp: async (input: Input): Promise<Page> =>
			JSON.parse((await mcp(input)).body.result.content[0].text),
		hubAi: (input: Input) => {
			const action = tools.assistantActions.find(
				({ name }) => name === "inventory_search",
			);
			if (!action) throw new Error("Hub AI has no inventory_search");
			return runAsSignedInUser({ user: { id: "u-admin" } }, () =>
				runAsAssistant(() => tools.invokeTool(action, input, "hub-ai")),
			) as Promise<Page>;
		},
		/** What the page computes, from the two requests it loads its data with. */
		ui: async ({ list, ...query }: Input): Promise<Page> => {
			const archive = await (await get("?format=workspace")).json();
			const saved: { hosts: HubHost[]; services: HubService[] } =
				archive.inventory;
			const page = <Row>(search: SearchList<Row>, rows: Row[]) => {
				const found = searchRows(search, rows, query);
				return {
					list,
					totalItems: found.total,
					nextOffset: found.nextOffset,
					items: found.rows.map((row) =>
						searchItem(search, row),
					) as Page["items"],
				};
			};
			if (list === "inventory")
				return page(
					inventorySearch,
					inventoryRows(saved.hosts, saved.services),
				);
			const { providers }: { providers: Provider[] } = await (
				await handleProvidersRequest(
					new Request(`${testOrigin}/api/providers`, {
						headers: sessionHeaders("member"),
					}),
				)
			).json();
			// The Downloads page lists exactly these rows from the same providers.
			if (list === "downloads")
				return page(downloadSearch, downloadQueueRows(providers, Date.now()));
			return page(
				containerSearch,
				containerInventory(providers, saved.services, Date.now()).rows,
			);
		},
	};
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	/** The admin-only surface that carries the pause and resume controls. */
	const actions = (session: string) =>
		handleActionRequest(
			new Request(`${testOrigin}/api/actions`, {
				method: "POST",
				headers: sessionHeaders(session),
				body: JSON.stringify({ action: "downloads_list_transfers", input: {} }),
			}),
		);
	/** What the pages load their rows from, as a signed-in member. */
	const pageData = async () => {
		const archive = await (await get("?format=workspace")).json();
		const { providers }: { providers: Provider[] } = await (
			await handleProvidersRequest(
				new Request(`${testOrigin}/api/providers`, {
					headers: sessionHeaders("member"),
				}),
			)
		).json();
		const saved: { hosts: HubHost[]; services: HubService[] } =
			archive.inventory;
		return { ...saved, providers };
	};
	return {
		tools,
		kb,
		get,
		mcp,
		surfaces,
		runAsSignedInUser,
		actions,
		pageData,
		db,
		schema,
	};
}

const queries: [Input, string[]][] = [
	// No sort named: devices and services together by name, then id.
	[
		{ list: "inventory" },
		["host:router", "service:files", "host:nas", "host:laptop", "service:plex"],
	],
	[{ list: "inventory", search: "MEDIA nas" }, ["host:nas"]],
	[
		{
			list: "inventory",
			filters: [{ field: "category", op: "eq", value: "Network appliance" }],
		},
		["host:router"],
	],
	[
		{
			list: "inventory",
			filters: [{ field: "role", op: "eq", value: "NAS" }],
		},
		["host:nas"],
	],
	[
		{
			list: "inventory",
			filters: [{ field: "type", op: "eq", value: "Service" }],
			sort: { field: "name", direction: "desc" },
		},
		["service:plex", "service:files"],
	],
	[
		{
			list: "inventory",
			search: "192.0.2",
			filters: [
				{ field: "status", op: "neq", value: "planned" },
				{ field: "address", op: "contains", value: "192.0.2.42:5" },
			],
		},
		["service:files"],
	],
	[
		{ list: "inventory", sort: { field: "address" }, limit: 2, offset: 2 },
		["service:files", "service:plex"],
	],
	[{ list: "containers", search: "plexinc" }, ["dock:container:plex"]],
	[
		{
			list: "containers",
			filters: [{ field: "condition", op: "eq", value: "attention" }],
		},
		["dock:container:bazarr", "dock:container:radarr"],
	],
	[
		{
			list: "containers",
			filters: [
				{ field: "port", op: "gte", value: 7000 },
				{ field: "state", op: "neq", value: "exited" },
			],
			sort: { field: "port", direction: "desc" },
			limit: 1,
		},
		["dock:container:plex"],
	],
	[{ list: "inventory", search: "100.64.0.42" }, ["host:nas"]],
	[
		{
			list: "inventory",
			filters: [{ field: "aliasIps", op: "eq", value: "192.0.2.43" }],
		},
		["host:nas"],
	],
];

it("returns the same rows, order and paging to the page, REST, Hub AI and MCP", async () => {
	const { surfaces } = await setup();
	for (const [input, ids] of queries) {
		const pages = {
			ui: await surfaces.ui(input),
			rest: await surfaces.rest(input),
			hubAi: await surfaces.hubAi(input),
			mcp: await surfaces.mcp(input),
		};
		const said = JSON.stringify(input);
		expect(
			pages.ui.items.map(({ id }) => id),
			said,
		).toEqual(ids);
		for (const name of ["rest", "hubAi", "mcp"] as const) {
			expect(pages[name].items, `${name} ${said}`).toEqual(pages.ui.items);
			expect(pages[name], `${name} ${said}`).toMatchObject({
				list: input.list,
				totalItems: pages.ui.totalItems,
				nextOffset: pages.ui.nextOffset,
			});
		}
	}
	// The values a row is matched by are the values every caller gets.
	expect((await surfaces.mcp(queries[1][0])).items).toEqual([
		{
			id: "host:nas",
			name: "Media NAS",
			type: "Device",
			address: "192.0.2.42",
			aliasIps: ["100.64.0.42", "192.0.2.43"],
			detail: "NAS",
			category: "Storage appliance",
			role: "NAS",
			status: "Recorded",
		},
	]);
	expect((await surfaces.rest(queries[7][0])).items).toEqual([
		{
			id: "dock:container:plex",
			name: "plex",
			image: "plexinc/pms",
			state: "running",
			stack: "media",
			source: "Media Docker",
			port: [32400, 32400],
			service: ["Plex"],
			condition: ["running"],
		},
	]);
}, 30_000);

it("pages every surface to the same whole list", async () => {
	const { surfaces } = await setup();
	const sort = { field: "name" } as const;
	const whole = (await surfaces.ui({ list: "inventory", sort })).items;
	expect(whole).toHaveLength(5);
	for (const name of ["rest", "hubAi", "mcp"] as const) {
		const seen: unknown[] = [];
		let offset: number | null = 0;
		while (offset !== null) {
			const page: Page = await surfaces[name]({
				list: "inventory",
				sort,
				limit: 2,
				offset,
			});
			expect(page.totalItems).toBe(5);
			seen.push(...page.items);
			offset = page.nextOffset;
		}
		expect(seen, name).toEqual(whole);
	}
	// Without a limit a caller gets the default page, not everything.
	expect(await surfaces.mcp({ list: "inventory" })).toMatchObject({
		limit: 50,
		offset: 0,
		nextOffset: null,
	});
}, 30_000);

it("decides who may read before anything is matched or returned", async () => {
	const { tools, kb, get, mcp, runAsSignedInUser } = await setup();
	const read = vi.spyOn(kb, "exportKnowledgeBase");
	const path = "?format=search&q=nas";
	for (const [session, status] of [
		["", 401],
		["banned", 403],
	] as const) {
		const response = await get(path, session);
		expect(response.status).toBe(status);
		expect(await response.text()).not.toContain("Media NAS");
	}
	// A machine credential never reaches the REST search; agents use MCP.
	for (const key of ["Authorization", "X-API-Key"]) {
		const headers = sessionHeaders("admin");
		headers.set(key, testMcpKeys.read);
		expect((await get(path, "admin", headers)).status).toBe(401);
	}
	const refused = await mcp({ search: "nas" }, "ak_unknown-key");
	expect(refused.status).toBe(401);
	expect(JSON.stringify(refused.body)).not.toContain("Media NAS");
	// No key identity, a borrowed one, or no signed-in owner: the reader check refuses first.
	await expect(
		tools.invokeAction("inventory_search", { search: "nas" }, "mcp"),
	).rejects.toThrow();
	await expect(
		tools.invokeAction("inventory_search", {}, "hub-ai", "borrowed"),
	).rejects.toThrow();
	expect(read).not.toHaveBeenCalled();

	for (const session of ["member", "admin"])
		expect((await get(path, session)).status).toBe(200);
	expect(
		(await mcp({ search: "nas" }, testMcpKeys.read)).body.result.content[0]
			.text,
	).toContain("Media NAS");
	await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
		tools.invokeAction("inventory_search", {}, "hub-ai"),
	);
	expect(read).toHaveBeenCalledTimes(4);
	// It reads, so a read-scope key has it and it is never a proposal.
	expect(
		tools.agentActions.find(({ name }) => name === "inventory_search"),
	).toMatchObject({ risk: "read", capability: "kb.read" });
}, 30_000);

it("refuses fields, operators and values outside the contract on every surface", async () => {
	const { tools, get, mcp } = await setup();
	for (const path of [
		"&filter=secret:eq:x",
		"&filter=type:contains:Dev",
		"&filter=type:eq:Robot",
		"&list=containers&filter=port:gte:high",
		"&list=users",
		"&sort=password:asc",
		"&sort=name:sideways",
		"&sort=",
		"&sort=:desc",
		"&sort=:",
		"&sort=name:",
		"&sort=name:asc:extra",
		"&sort=name::asc",
		"&limit=0",
		"&limit=201",
		"&limit=",
		"&limit=%20",
		"&offset=-1",
		"&offset=%20",
		"&offset=%201%20",
		"&list=containers&filter=port:eq:%20",
		"&list=containers&filter=port:eq:",
		"&list=containers&filter=port:eq:%2080",
		`&q=${"x".repeat(257)}`,
		"&search=plex",
		"&q=nas&Limit=5",
		"&q=nas&q=plex",
		"&limit=5&limit=6",
		"&list=inventory&list=containers",
	]) {
		const response = await get(`?format=search${path}`);
		expect(response.status, path).toBe(400);
		expect(await response.json()).toEqual({
			ok: false,
			error: "Invalid action input",
		});
	}
	// A valid single-segment sort without :direction still defaults to ascending.
	const singleSort = await get("?format=search&sort=name");
	expect(singleSort.status).toBe(200);
	expect(
		(await singleSort.json()).items.map(({ id }: { id: string }) => id),
	).toEqual([
		"host:router",
		"service:files",
		"host:nas",
		"host:laptop",
		"service:plex",
	]);
	for (const input of [
		{ filters: [{ field: "secret", op: "eq", value: "x" }] },
		{ list: "containers", filters: [{ field: "port", op: "eq", value: "80" }] },
		{ sort: { field: "password" } },
		{ limit: 500 },
		{ unknown: true },
	]) {
		await expect(
			tools.invokeAction("inventory_search", input, "mcp", "key-read"),
		).rejects.toMatchObject({ status: 400 });
		const answer = await mcp(input);
		expect(JSON.stringify(answer.body)).not.toContain("Media NAS");
		expect(answer.body.result?.isError ?? Boolean(answer.body.error)).toBe(
			true,
		);
	}
}, 30_000);

it("sets apart what nobody confirmed for a model, and matches none of it", async () => {
	const { kb, surfaces } = await setup();
	const search = kb.searchKnowledgeBase;
	vi.spyOn(kb, "searchKnowledgeBase").mockImplementation(async (...args) => {
		const found = await search(...args);
		return {
			...found,
			hosts: found.hosts.map((host) =>
				host.id === "laptop"
					? { ...host, provenance: { basis: "inferred", run: "run-1" } }
					: host,
			),
		};
	});
	const laptop = { list: "inventory", search: "laptop" } as const;
	for (const name of ["mcp", "hubAi"] as const) {
		// Found by its id and its address; the name and kind an agent wrote are left out.
		expect((await surfaces[name](laptop)).items, name).toEqual([
			{
				id: "host:laptop",
				name: "laptop",
				type: "Device",
				address: "192.0.2.50",
				status: "planned",
			},
		]);
		for (const word of ["Owner", "Computer"])
			expect(
				(await surfaces[name]({ list: "inventory", search: word })).totalItems,
			).toBe(0);
	}
	// The signed-in person sees the record as the Devices page shows it.
	expect(
		(await surfaces.rest({ list: "inventory", search: "Owner" })).items,
	).toMatchObject([{ id: "host:laptop", name: "Owner laptop" }]);
}, 30_000);

const paused = { field: "state", op: "eq", value: "paused" } as const;
const downloadQueries: [Input, string[]][] = [
	[
		{ list: "downloads", sort: { field: "name" } },
		[
			"Broken.Release",
			"Concert.2030.FLAC",
			"Episode.0.1080p",
			"Episode.2.1080p",
			"Episode.4.1080p",
			"Episode.9.720p",
			"Linux.Image.2030",
			"Old.Archive",
		],
	],
	// The state the queue's filter buttons use, as the page classifies each status.
	[
		{ list: "downloads", filters: [paused], sort: { field: "name" } },
		["Concert.2030.FLAC", "Episode.4.1080p"],
	],
	[
		{
			list: "downloads",
			filters: [{ field: "state", op: "eq", value: "warning" }],
			sort: { field: "name" },
		},
		["Broken.Release", "Old.Archive"],
	],
	[
		{
			list: "downloads",
			filters: [{ field: "state", op: "eq", value: "unknown" }],
		},
		["Episode.9.720p"],
	],
	// Every word, in the title, the source or the status with its note.
	[
		{ list: "downloads", search: "EPISODE sabnzbd", sort: { field: "name" } },
		["Episode.0.1080p", "Episode.2.1080p", "Episode.4.1080p"],
	],
	[{ list: "downloads", search: "unpack failed" }, ["Broken.Release"]],
	[
		{
			list: "downloads",
			search: "episode",
			filters: [
				{ field: "source", op: "contains", value: "attic" },
				{ field: "state", op: "neq", value: "paused" },
			],
		},
		["Episode.9.720p"],
	],
	[
		{
			list: "downloads",
			filters: [{ field: "state", op: "neq", value: "active" }],
			sort: { field: "name", direction: "desc" },
			limit: 2,
			offset: 1,
		},
		["Episode.9.720p", "Episode.4.1080p"],
	],
	[{ list: "downloads", search: "no such download" }, []],
];

it("returns the same download transfers, order and paging to the page, REST, Hub AI and MCP", async () => {
	const { surfaces } = await setup();
	for (const [input, names] of downloadQueries) {
		const said = JSON.stringify(input);
		const ui = await surfaces.ui(input);
		expect(
			ui.items.map((item) => (item as { name?: string }).name),
			said,
		).toEqual(names);
		for (const name of ["rest", "hubAi", "mcp"] as const) {
			const page = await surfaces[name](input);
			expect(page.items, `${name} ${said}`).toEqual(ui.items);
			expect(page, `${name} ${said}`).toMatchObject({
				list: "downloads",
				totalItems: ui.totalItems,
				nextOffset: ui.nextOffset,
			});
		}
	}
	// Without a sort every surface keeps the order the queue lists the transfers in.
	const queue = (await surfaces.ui({ list: "downloads" })).items;
	expect(queue).toHaveLength(8);
	for (const name of ["rest", "hubAi", "mcp"] as const) {
		expect((await surfaces[name]({ list: "downloads" })).items, name).toEqual(
			queue,
		);
		const seen: unknown[] = [];
		let offset: number | null = 0;
		while (offset !== null) {
			const page: Page = await surfaces[name]({
				list: "downloads",
				limit: 3,
				offset,
			});
			expect(page.totalItems).toBe(8);
			seen.push(...page.items);
			offset = page.nextOffset;
		}
		expect(seen, name).toEqual(queue);
	}
	// A row is what the queue shows of a transfer, and nothing else.
	expect(
		(await surfaces.mcp({ list: "downloads", search: "episode.0" })).items,
	).toEqual([
		{
			id: "sab:transfer:transfer:nzo-0",
			name: "Episode.0.1080p",
			source: "Main SABnzbd SABnzbd",
			status: "Downloading 1.4 GB left",
			state: "active",
		},
	]);
}, 30_000);

it("lets a member read the download search without any of the admin's controls", async () => {
	const { tools, get, mcp, actions } = await setup();
	const path = "?format=search&list=downloads&filter=state:eq:paused";
	// Nobody signed in, a banned account, a machine credential or an unknown key gets nothing.
	for (const [session, status] of [
		["", 401],
		["banned", 403],
	] as const) {
		const response = await get(path, session);
		expect(response.status).toBe(status);
		expect(await response.text()).not.toContain("Concert.2030.FLAC");
	}
	for (const key of ["Authorization", "X-API-Key"]) {
		const headers = sessionHeaders("admin");
		headers.set(key, testMcpKeys.read);
		expect((await get(path, "admin", headers)).status).toBe(401);
	}
	const refused = await mcp(
		{ list: "downloads", filters: [paused] },
		"ak_unknown-key",
	);
	expect(refused.status).toBe(401);
	expect(JSON.stringify(refused.body)).not.toContain("Concert.2030.FLAC");
	await expect(
		tools.invokeAction("inventory_search", { list: "downloads" }, "mcp"),
	).rejects.toThrow();
	await expect(
		tools.invokeAction(
			"inventory_search",
			{ list: "downloads" },
			"hub-ai",
			"borrowed",
		),
	).rejects.toThrow();

	// A member and a read-scope key both read the same rows.
	const member = await get(path, "member");
	expect(member.status).toBe(200);
	expect(member.headers.get("Cache-Control")).toBe("no-store");
	const body = await member.text();
	const key = (await mcp({ list: "downloads", filters: [paused] })).body.result
		.content[0].text;
	expect(JSON.parse(key).items).toEqual(JSON.parse(body).items);
	expect(
		JSON.parse(body).items.map(({ name }: { name: string }) => name),
	).toEqual(["Concert.2030.FLAC", "Episode.4.1080p"]);
	// Rows only: no opt-in state, no operation and no transfer id a control would need.
	for (const text of [body, key]) {
		expect(text).not.toMatch(
			/controls|operation|resume|transferId|baseUrl|192\.0\.2/i,
		);
		for (const item of JSON.parse(text).items)
			expect(Object.keys(item).sort()).toEqual([
				"id",
				"name",
				"source",
				"state",
				"status",
			]);
	}
	// The surface that carries the controls stays the administrator's.
	expect((await actions("member")).status).toBe(403);
	expect((await actions("")).status).toBe(401);
	const admin = await actions("admin");
	expect(admin.status).toBe(200);
	expect(JSON.stringify(await admin.json())).toContain("controlsEnabled");
}, 30_000);

it("refuses download queries outside the contract on every surface", async () => {
	const { tools, get, mcp, runAsSignedInUser } = await setup();
	for (const path of [
		"&filter=state:eq:stalled",
		"&filter=state:contains:pa",
		"&filter=state:gte:paused",
		"&filter=progress:gte:50",
		"&filter=controlsEnabled:eq:true",
		"&filter=name:eq:",
		"&sort=progress:desc",
		"&sort=name:up",
		"&limit=201",
		"&offset=1.5",
		`&q=${"x".repeat(257)}`,
	]) {
		const response = await get(`?format=search&list=downloads${path}`);
		expect(response.status, path).toBe(400);
		const body = await response.text();
		expect(JSON.parse(body)).toEqual({
			ok: false,
			error: "Invalid action input",
		});
		expect(body).not.toContain("Episode");
	}
	for (const query of [
		{ filters: [{ field: "state", op: "eq", value: "stalled" }] },
		{ filters: [{ field: "state", op: "contains", value: "pa" }] },
		{ filters: [{ field: "controlsEnabled", op: "eq", value: "true" }] },
		{ filters: [{ field: "name", op: "eq", value: 4 }] },
		{ sort: { field: "progress" } },
		{ limit: 0 },
		{ providerId: "sab" },
	]) {
		const input = { list: "downloads", ...query };
		await expect(
			tools.invokeAction("inventory_search", input, "mcp", "key-read"),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			runAsSignedInUser({ user: { id: "u-admin" } }, () =>
				tools.invokeAction("inventory_search", input, "hub-ai"),
			),
		).rejects.toMatchObject({ status: 400 });
		const answer = await mcp(input);
		expect(JSON.stringify(answer.body)).not.toContain("Episode");
		expect(answer.body.result?.isError ?? Boolean(answer.body.error)).toBe(
			true,
		);
	}
}, 30_000);

it("orders devices and services the same way on the screen, REST and MCP", async () => {
	const { surfaces, pageData } = await setup();
	// A device with a service's name, so the id has to decide.
	await editKnowledge({
		inventory: {
			hosts: [
				{ id: "zz-files", name: "files", role: "Server", ip: "192.0.2.99" },
			],
		},
	});
	const { hosts, services } = await pageData();
	/** The screen's own ordering: what the Devices page calls with its rows. */
	const screen = (query: SearchQuery) =>
		searchRows(inventorySearch, inventoryRows(hosts, services), query).rows.map(
			({ id }) => id,
		);
	const byName = [
		"host:router",
		"host:zz-files",
		"service:files",
		"host:nas",
		"host:laptop",
		"service:plex",
	];
	// The default: name, then id. Naming that sort gives the same list.
	expect(screen({})).toEqual(byName);
	expect(screen({ sort: { field: "name" } })).toEqual(byName);
	const sorts: SearchQuery[] = [
		{},
		{ sort: { field: "name" } },
		{ sort: { field: "name", direction: "desc" } },
		{ sort: { field: "type" } },
		{ sort: { field: "address", direction: "desc" } },
		{ sort: { field: "status" } },
		{ search: "192.0.2.42" },
		{ filters: [{ field: "type", op: "eq", value: "Device" }] },
	];
	for (const query of sorts) {
		const said = JSON.stringify(query);
		const expected = screen(query);
		expect(expected.length, said).toBeGreaterThan(1);
		for (const name of ["rest", "mcp", "hubAi"] as const) {
			const page = await surfaces[name]({ list: "inventory", ...query });
			expect(
				page.items.map(({ id }) => id),
				`${name} ${said}`,
			).toEqual(expected);
		}
	}
	// Reversed names keep equal names in id order.
	expect(screen({ sort: { field: "name", direction: "desc" } })).toEqual([
		"service:plex",
		"host:laptop",
		"host:nas",
		"host:zz-files",
		"service:files",
		"host:router",
	]);
}, 30_000);

it("keeps Compose stacks together on the screen, in the order REST and MCP list them", async () => {
	const { surfaces, pageData, db, schema } = await setup();
	// A second stack on the same connection and a second connection, so grouping has work to do.
	db.insert(schema.providers)
		.values({
			id: "dock2",
			kind: "docker",
			driver: "docker",
			name: "Attic Docker",
			baseUrl: "http://192.0.2.6:2375",
			configJson: JSON.stringify({
				reading: {
					ok: true,
					checkedAt: new Date().toISOString(),
					detail: "ok",
					items: [
						container("prowlarr", "running", 9696, { stack: "tools" }),
						container("adguard", "running", 3000, { stack: "tools" }),
						container("lidarr", "exited", 8686),
					],
				},
			}),
		})
		.run();
	const { services, providers } = await pageData();
	const rows = containerInventory(providers, services, Date.now()).rows;
	expect(rows).toHaveLength(7);
	const queries: SearchQuery[] = [
		{},
		{ sort: { field: "name" } },
		{ sort: { field: "name", direction: "desc" } },
		{ sort: { field: "port", direction: "desc" } },
		{ sort: { field: "state" } },
		{ search: "running", sort: { field: "name" } },
	];
	let regrouped = 0;
	for (const query of queries) {
		const said = JSON.stringify(query);
		/** The screen's own ordering: the stacks the Containers page renders, top to bottom. */
		const groups = containerGroups(rows, query);
		const screen = groups.flatMap((group) => group.rows.map(({ key }) => key));
		// Three stacks; the search for "running" leaves one of them out.
		expect(groups.length, said).toBe(query.search ? 2 : 3);
		for (const name of ["rest", "mcp"] as const) {
			const flat = (
				await surfaces[name]({ list: "containers", ...query })
			).items.map(({ id }) => id);
			// The same rows, and inside every stack the flat list's order.
			expect([...flat].sort(), `${name} ${said}`).toEqual([...screen].sort());
			for (const group of groups) {
				const keys = group.rows.map(({ key }) => key);
				expect(
					flat.filter((id) => keys.includes(id)),
					`${name} ${group.name} ${said}`,
				).toEqual(keys);
			}
			// The stacks follow the flat list too: each starts where its first row stands in it.
			const starts = groups.map((group) => flat.indexOf(group.rows[0].key));
			expect(starts, `${name} ${said}`).toEqual(
				[...starts].sort((a, b) => a - b),
			);
			if (JSON.stringify(flat) !== JSON.stringify(screen)) regrouped += 1;
		}
	}
	// For one connection and no sort the flat list is already stack by stack, so the two are one.
	// (Across connections the flat list runs by stack name, and the page keeps each connection's own.)
	const own = rows.filter(({ providerId }) => providerId === "dock");
	expect(
		containerGroups(own, {}).flatMap((group) =>
			group.rows.map(({ key }) => key),
		),
	).toEqual(
		(
			await surfaces.rest({
				list: "containers",
				filters: [{ field: "source", op: "eq", value: "Media Docker" }],
			})
		).items.map(({ id }) => id),
	);
	// And a sort did pull stacks apart in the flat list here, so the comparison was not idle.
	expect(regrouped).toBeGreaterThan(0);
}, 30_000);
