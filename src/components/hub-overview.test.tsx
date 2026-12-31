import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { Provider, Reading } from "#/lib/adapters/providers";
import { overviewServices, Workspace } from "./hub";
import { HubAssistantBar } from "./hub-assistant";
import { sampleArchive } from "./hub-data";
import { deviceDetailHash } from "./hub-navigation";
import { WorkspaceHotkeys } from "./workspace-hotkeys";

// The sign-in client keeps the fetch it finds when it loads; the Account page then has no server.
vi.hoisted(() => {
	globalThis.fetch = async () => Response.json(null, { status: 500 });
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];
afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	vi.unstubAllGlobals();
});

type Props = Parameters<typeof Workspace>[0];
const at = new Date("2026-01-01T00:00:00Z");
const session = (role: "admin" | "user"): Props["session"] => ({
	session: {
		id: "s",
		token: "test-token",
		userId: "u",
		expiresAt: new Date("2040-01-01T00:00:00Z"),
		createdAt: at,
		updatedAt: at,
	},
	user: {
		id: "u",
		name: "Test Person",
		email: "person@example.test",
		emailVerified: true,
		image: null,
		role,
		isAnonymous: false,
		banned: false,
		banReason: null,
		banExpires: null,
		twoFactorEnabled: false,
		createdAt: at,
		updatedAt: at,
	},
	access: { canManageUsers: role === "admin" },
});

const connection = (
	driver: Provider["driver"],
	name: string,
	reading?: Partial<Reading>,
): Provider => ({
	id: name.toLowerCase(),
	driver,
	name,
	baseUrl: "https://192.0.2.10",
	updatedAt: new Date().toISOString(),
	...(reading && {
		reading: {
			ok: true,
			checkedAt: new Date().toISOString(),
			detail: "",
			items: [],
			...reading,
		},
	}),
});
const film = {
	id: "f",
	name: "Example Film",
	kind: "stream" as const,
	status: "Playing",
	detail: "Movie",
	progress: 61,
};
const transfer = {
	id: "t",
	name: "Example Show",
	kind: "transfer" as const,
	status: "Downloading",
	detail: "1.2 GB",
	progress: 72,
};

async function overview(
	providers: Provider[] | "error",
	{
		role = "admin" as "admin" | "user",
		sample = false,
		at = "#overview",
		archive = sampleArchive as Props["privateArchive"],
		organization = undefined as { id: string; name: string } | undefined,
		answers = {} as Record<string, unknown>,
		storageGetItem = (() => null) as (key: string) => string | null,
		createNodeMock = (() => null) as (element: ReactElement) => unknown,
		width = undefined as number | undefined,
	} = {},
) {
	let hash = at;
	const location = {
		get hash() {
			return hash;
		},
		set hash(next: string) {
			hash = next.startsWith("#") ? next : `#${next}`;
		},
	};
	const quiet = {
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	};
	vi.stubGlobal("window", {
		...quiet,
		location,
		localStorage: { getItem: storageGetItem, setItem: vi.fn() },
		scrollTo: vi.fn(),
		...(width && {
			matchMedia: (query: string) => ({
				...quiet,
				matches: [...query.matchAll(/(min|max)-width: ([\d.]+)px/g)].every(
					([, edge, px]) =>
						edge === "min" ? width >= Number(px) : width <= Number(px),
				),
			}),
		}),
		setTimeout: globalThis.setTimeout,
		clearTimeout: globalThis.clearTimeout,
	});
	vi.stubGlobal("document", {
		...quiet,
		activeElement: null,
		body: null,
		querySelector: vi.fn(),
		getElementById: vi.fn(() => null),
		getRootNode() {
			return this;
		},
	});
	vi.stubGlobal("self", {});
	vi.stubGlobal("scrollTo", vi.fn());
	const fetched = vi.fn(
		async (input: RequestInfo | URL, _init?: RequestInit) => {
			const path = String(input).split("?")[0];
			if (path in answers) return Response.json(answers[path]);
			const known = String(input).includes("/api/providers");
			if (!known || providers === "error")
				return Response.json({ error: "Not here" }, { status: 500 });
			return Response.json({ providers });
		},
	);
	vi.stubGlobal("fetch", fetched);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<QueryClientProvider client={client}>
				<Workspace
					session={
						{
							...session(role),
							...(organization && {
								access: {
									canManageUsers: true,
									organization: {
										...organization,
										role: "owner",
										canManage: true,
									},
								},
							}),
						} as Props["session"]
					}
					privateArchive={archive}
					sample={sample}
					onSample={vi.fn()}
					onArchive={vi.fn()}
					refreshArchive={vi.fn(async () => undefined)}
					onUnauthorized={vi.fn()}
					onSignOut={vi.fn(async () => undefined)}
					onAddAccount={vi.fn()}
				/>
			</QueryClientProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: [`/${at}`] }),
	});
	await router.load();
	let tree: ReactTestRenderer | undefined;
	await act(async () => {
		tree = create(<RouterProvider router={router} />, { createNodeMock });
	});
	if (!tree) throw new Error("not mounted");
	const shown = tree;
	mounted.push(shown);
	for (let i = 0; i < 5; i++)
		await act(async () => {
			await new Promise((done) => setTimeout(done, 5));
		});
	const card = (id: string) =>
		shown.root.findAll(
			({ type, props }) =>
				type === "section" && props["aria-labelledby"] === id,
		)[0];
	const words = (id: string) => {
		const read = (node: unknown): string =>
			typeof node === "string"
				? node
				: ((node as { children?: unknown[] })?.children ?? [])
						.map(read)
						.join(" ");
		return read(card(id)).replace(/\s+/g, " ").trim();
	};
	const press = (id: string, label: RegExp) => {
		const button = card(id)
			?.findAllByType("button")
			.find(
				({ props, children }) =>
					label.test(String(props["aria-label"] ?? "")) ||
					label.test(children.filter((c) => typeof c === "string").join("")),
			);
		if (!button) throw new Error(`no button ${label}`);
		return act(async () => button.props.onClick());
	};
	const textOf = (node: unknown): string =>
		typeof node === "string"
			? node
			: ((node as { children?: unknown[] })?.children ?? [])
					.map(textOf)
					.join(" ");
	const storageText = () => {
		const wrapped = shown.root.findAll(
			({ type, props }) =>
				type === "div" &&
				String(props.className ?? "").includes("storage-panel-with-free"),
		)[0];
		const panel = shown.root.findAll(
			({ type, props }) =>
				type === "section" &&
				String(props.className ?? "").includes("storage-panel"),
		)[0];
		return wrapped || panel
			? textOf(wrapped ?? panel)
					.replace(/\s+/g, " ")
					.trim()
			: "";
	};
	const back = () =>
		shown.root.findAll(
			({ type, props }) =>
				type === "button" &&
				String(props.className ?? "").includes("page-back"),
		);
	const selectedTransfer = () =>
		shown.root.findAll(
			({ type, props }) =>
				typeof type === "string" &&
				String(props["aria-label"] ?? "").startsWith("Transfer details for"),
		)[0]?.props["aria-label"];
	const networkSubtitle = () => {
		const node = shown.root.findAll(
			({ props }) => props["data-network-subtitle"] !== undefined,
		)[0];
		return node ? textOf(node).replace(/\s+/g, " ").trim() : undefined;
	};
	const buttonTexts = () =>
		shown.root
			.findAllByType("button")
			.map((button) => textOf(button).replace(/\s+/g, " ").trim());
	const pageText = () => textOf(shown.root);
	return {
		root: shown.root,
		history: router.history,
		pageText,
		words,
		press,
		card,
		location,
		fetched,
		storageText,
		back,
		selectedTransfer,
		networkSubtitle,
		buttonTexts,
	};
}
const playing = "overview-playing";
const queue = "overview-downloads";

it("shows what plays and what downloads, for members too, and opens both pages", async () => {
	const sources = [
		connection("plex", "Plex", { items: [film] }),
		connection("sabnzbd", "Sab", { items: [transfer] }),
	];
	const view = await overview(sources, { role: "user" });
	expect(view.words(playing)).toMatch(
		/Example Film.*Playing · Movie · Plex.*61/,
	);
	expect(view.words(queue)).toMatch(
		/1 in queue.*Example Show.*72.*Downloading/,
	);
	// A member gets no way into connections, and nobody a transfer control.
	expect(view.words(playing) + view.words(queue)).not.toMatch(
		/Connections|Pause|Resume/,
	);
	const calls = view.fetched.mock.calls.filter(([url]) =>
		String(url).includes("/api/providers"),
	);
	expect(calls).toHaveLength(1);
	for (const [, init] of view.fetched.mock.calls)
		expect(init?.method ?? "GET").toBe("GET");
	await view.press(playing, /Open media/);
	expect(view.location.hash).toBe("#media");
	const row = await overview(sources);
	await act(async () =>
		row.card(playing).findByProps({ className: "hub-row" }).props.onClick(),
	);
	expect(row.location.hash).toBe("#media");
	const again = await overview(sources);
	await again.press(queue, /View queue for Example Show/);
	expect(again.location.hash).toBe("#downloads");
});

it("opens Downloads with the transfer whose row was pressed", async () => {
	const other = { ...transfer, id: "o", name: "Other Show" };
	const view = await overview([
		connection("sabnzbd", "Sab", { items: [transfer, other] }),
	]);
	await act(async () =>
		view
			.card(queue)
			.findAllByProps({ className: "hub-row min-w-0" })[1]
			.props.onClick(),
	);
	expect(view.location.hash).toBe("#downloads");
	expect(view.selectedTransfer()).toBe("Transfer details for Other Show");
});

it("tells empty, disconnected, unchecked, failed and old readings apart", async () => {
	const idle = await overview([
		connection("plex", "Plex", {}),
		connection("sabnzbd", "Sab", {}),
	]);
	expect(idle.words(playing)).toContain("Nothing playing in the last check.");
	expect(idle.words(queue)).toContain("No downloads in the last check.");

	const none = await overview([]);
	expect(none.words(playing)).toContain("Connect Plex, Jellyfin or Tautulli");
	await none.press(queue, /Open Connections/);
	expect(none.location.hash).toBe("#connections");
	const member = await overview([], { role: "user" });
	expect(member.words(playing)).toContain("No media server is connected yet.");
	expect(member.words(queue)).not.toContain("Connections");

	const unread = await overview([
		connection("plex", "Plex"),
		connection("sabnzbd", "Sab", { ok: false, detail: "Refused" }),
	]);
	expect(unread.words(playing)).toMatch(
		/unknown until.*Plex : Not checked yet/,
	);
	expect(unread.words(queue)).toMatch(/unknown until.*Sab : Last check failed/);
	expect(unread.words(playing) + unread.words(queue)).not.toMatch(
		/Nothing playing|No downloads/,
	);

	const old = await overview([
		connection("plex", "Plex", {
			items: [film],
			checkedAt: "2026-01-01T00:00:00Z",
		}),
	]);
	expect(old.words(playing)).toMatch(/Example Film.*out of date/);
	// Without a schedule a reading counts as current for a day, so its age is said.
	const hours = new Date(Date.now() - 20 * 3_600_000).toISOString();
	const aged = await overview([
		connection("plex", "Plex", { items: [film], checkedAt: hours }),
		connection("sabnzbd", "Sab", { items: [transfer] }),
		connection("sonarr", "Sonarr", {
			items: [{ ...transfer, id: "s" }],
			checkedAt: hours,
		}),
	]);
	expect(aged.words(playing)).toContain("Checked 20 h ago");
	expect(aged.words(queue)).toContain("Oldest check 20 h ago");
	// Both apps report the same download: entries, never two downloads.
	expect(aged.words(queue)).toContain("2 entries from 2 apps");

	const broken = await overview("error");
	expect(broken.words(playing)).not.toMatch(/Nothing playing|Connect Plex/);
	expect(broken.words(queue)).not.toMatch(/No downloads|Connect a download/);
});

it("keeps private readings out of the sample", async () => {
	const view = await overview([connection("plex", "Plex", { items: [film] })], {
		sample: true,
	});
	expect(view.card(playing)).toBeUndefined();
	expect(view.card(queue)).toBeUndefined();
});

it("shows matched NAS capacity and bay temperatures on the signed-in overview, omitting unreported values", async () => {
	const nasExport: Provider = {
		...connection("synology", "Media NAS Export", {
			items: [
				{
					id: "synology:disk:Drive 1",
					name: "Drive 1",
					kind: "drive",
					status: "Healthy",
					labels: {
						exported: new Date().toISOString(),
						type: "drive",
						temperatureC: "36",
					},
				},
				{
					id: "synology:storage:Media",
					name: "Media",
					kind: "drive",
					status: "Normal",
					progress: 58,
					labels: {
						exported: new Date().toISOString(),
						type: "storage",
						usedBytes: "18400000000000",
						totalBytes: "32000000000000",
					},
				},
			],
		}),
		baseUrl: "http://192.168.1.42:8080",
	};
	const view = await overview([nasExport]);
	const text = view.storageText();
	expect(text).toContain("18.4 TB of 32 TB");
	expect(text).toContain("13.6 TB free");
	expect(text).toContain("58 %");
	expect(text).toContain("36 °");

	const empty = await overview([]);
	const emptyText = empty.storageText();
	expect(emptyText).not.toContain(" of ");
	expect(emptyText).not.toContain("free");
	expect(emptyText).not.toContain("°");
});

it("shows the recorded network zone, and lets only those who may add an app", async () => {
	const network = await overview([], { at: "#network" });
	expect(network.networkSubtitle()).toBe(
		"How devices and apps are reached · home.example",
	);

	const inventory = { ...sampleArchive.inventory };
	delete inventory.domain;
	const noZone = await overview([], {
		at: "#network",
		archive: { ...sampleArchive, inventory },
	});
	expect(noZone.networkSubtitle()).toBe("How devices and apps are reached");

	const apps = await overview([], { at: "#services" });
	expect(apps.buttonTexts()).toContain("Add app");
	const member = await overview([], { at: "#services", role: "user" });
	expect(member.buttonTexts()).not.toContain("Add app");

	// The sample has no recorded network, so it names none.
	const sampleNetwork = await overview([], { at: "#network", sample: true });
	expect(sampleNetwork.networkSubtitle()).toBe(
		"How devices and apps are reached",
	);
});

it("explains Devices and Apps under their titles, and shows real counts under More", async () => {
	const lines = {
		"#devices": "The machines on your network",
		"#services": "What you open and use",
	};
	for (const [at, line] of Object.entries(lines))
		for (const sample of [false, true])
			expect((await overview([], { at, sample })).pageText()).toContain(line);

	const more = await overview(
		[connection("technitium", "Private DNS", { items: [] })],
		{ at: "#more" },
	);
	expect(more.pageText()).toContain("1 connection");
	expect(
		(await overview([], { at: "#more", sample: true })).pageText(),
	).toContain("Home Assistant devices and scenes");
});

it("shows the saved connection-check interval on Overview, including when checks are off", async () => {
	const archive: Props["privateArchive"] = {
		version: 1,
		inventory: { domain: "lab.example" },
		facts: [],
	};
	const provider = connection("technitium", "Private DNS", { items: [] });
	const scheduled = await overview(
		[
			{
				...provider,
				schedule: {
					intervalMinutes: 15,
					nextAt: new Date().toISOString(),
					failures: 0,
				},
			},
		],
		{ archive },
	);
	expect(scheduled.words("network-adapters")).toContain(
		"Connection checks · Every 15 minutes",
	);
	const unscheduled = await overview([provider], { archive });
	expect(unscheduled.words("network-adapters")).toContain(
		"Automatic connection checks off",
	);
});

it("offers one way back on phone subpages, and leaves device details its own", async () => {
	const label = ({ props }: { props: Record<string, unknown> }) =>
		props["aria-label"];
	const smart = await overview([], { sample: true, at: "#smart" });
	expect(smart.back().map(label)).toEqual(["Back to More"]);
	expect(smart.back()[0].props.className).toContain("md:hidden");
	await act(async () => smart.back()[0].props.onClick());
	expect(smart.location.hash).toBe("#more");

	// Their tab and the row of views lead back from these.
	for (const at of ["#overview", "#devices", "#requests", "#routines"])
		expect((await overview([], { sample: true, at })).back(), at).toEqual([]);

	const id = sampleArchive.inventory.hosts?.[0]?.id;
	const details = await overview([], { sample: true, at: `#devices/${id}` });
	expect(details.back().map(label)).toEqual(["Back to devices"]);
});

const elementText = (node: unknown): string => {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(elementText).join(" ");
	if (node && typeof node === "object" && "props" in node)
		return elementText(
			(node as { props?: { children?: unknown } }).props?.children,
		);
	return "";
};

it("routes desktop Overview service tiles to Media, Services and Network in both signed-in and sample modes", async () => {
	const destinations = [
		["Plex", "#media"],
		["Jellyfin", "#media"],
		["Sonarr", "#services"],
		["Radarr", "#services"],
		["Technitium", "#network"],
		["Caddy", "#network"],
	] as const;

	for (const sample of [false, true]) {
		for (const [name, expectedHash] of destinations) {
			const view = await overview([], { sample });
			const servicesCard = view.root.find(
				({ type, props }) =>
					type === "section" &&
					String(props.className ?? "").includes("hub-services"),
			);
			const tile = servicesCard
				.findAllByType("button")
				.find(
					(button) =>
						button.findAll((node) => node.children.includes(name)).length > 0,
				);
			if (!tile) throw new Error(`Missing Overview tile ${name}`);
			await act(async () => tile.props.onClick());
			expect(view.location.hash, `${sample ? "sample" : "live"}:${name}`).toBe(
				expectedHash,
			);
			if (sample) expect(view.fetched).not.toHaveBeenCalled();
		}
	}

	const customArchive: Props["privateArchive"] = {
		...sampleArchive,
		inventory: {
			...sampleArchive.inventory,
			services: [
				{
					id: "notes",
					name: "Lab Wiki",
					category: "Docs",
					host: "nas",
					ip: "192.168.1.42",
					port: 8088,
					url: "https://wiki.home.example",
				},
			],
		},
	};
	const custom = await overview([], { archive: customArchive });
	const servicesCard = custom.root.find(
		({ type, props }) =>
			type === "section" &&
			String(props.className ?? "").includes("hub-services"),
	);
	const wikiTile = servicesCard
		.findAllByType("button")
		.find(
			(button) =>
				button.findAll((node) => node.children.includes("Lab Wiki")).length > 0,
		);
	if (!wikiTile) throw new Error("Missing custom Lab Wiki tile");
	await act(async () => wikiTile.props.onClick());
	expect(custom.location.hash).toBe("#overview");
	const openDialog = custom.root.find(
		({ props }) =>
			props.open === true && typeof props.onOpenChange === "function",
	);
	expect(elementText(openDialog.props.children)).toContain("Lab Wiki");
});

it("makes the mobile Overview Traffic and SampleTraffic cards accessible controls to Network only on Overview", async () => {
	const liveOverview = await overview([]);
	const liveTraffic = liveOverview.card("traffic-heading");
	const liveButton = liveTraffic.findByProps({ "data-traffic-network": true });
	expect(liveButton.type).toBe("button");
	expect(liveButton.props.type).toBe("button");
	expect(liveButton.props["aria-label"]).toBe("Open network");
	expect(String(liveButton.props.className)).toContain("md:hidden");
	await act(async () => liveButton.props.onClick());
	expect(liveOverview.location.hash).toBe("#network");
	expect(
		liveOverview.root.findAll(
			({ props }) => props["data-traffic-network"] !== undefined,
		),
	).toHaveLength(0);

	const sampleOverview = await overview([], { sample: true });
	const sampleButton = sampleOverview.root.findByProps({
		"data-traffic-network": true,
	});
	expect(sampleButton.type).toBe("button");
	expect(sampleButton.props.type).toBe("button");
	expect(sampleButton.props["aria-label"]).toBe("Open network");
	expect(String(sampleButton.props.className)).toContain("md:hidden");
	await act(async () => sampleButton.props.onClick());
	expect(sampleOverview.location.hash).toBe("#network");
	expect(sampleOverview.fetched).not.toHaveBeenCalled();
	expect(
		sampleOverview.root.findAll(
			({ props }) => props["data-traffic-network"] !== undefined,
		),
	).toHaveLength(0);
});

it("routes linked Container rows and preserves inspect for unlinked containers", async () => {
	await import("./container-inventory");
	const dockerProvider = connection("docker", "Media Docker", {
		items: ["sonarr", "radarr", "sabnzbd", "jellyfin", "bazarr"].map(
			(name) => ({
				id: `container:${name}`,
				name,
				kind: "container" as const,
				status: "running",
				labels: { state: "running", stack: "media" },
			}),
		),
	});
	const linkedArchive: Props["privateArchive"] = {
		...sampleArchive,
		inventory: {
			...sampleArchive.inventory,
			services: (sampleArchive.inventory.services ?? []).filter(
				(item) => item.id !== "bazarr",
			),
		},
	};
	const linkedCases = [
		["sonarr", "#services", "services"],
		["radarr", "#services", "services"],
		["sabnzbd", "#downloads", "downloads"],
		["jellyfin", "#media", "media"],
	] as const;

	for (const layoutProp of ["data-container-table", "data-container-list"]) {
		for (const [name, expectedHash, destination] of linkedCases) {
			const view = await overview([dockerProvider], {
				at: "#containers",
				archive: linkedArchive,
			});
			const layout = view.root.findByProps({ [layoutProp]: true });
			const row = layout.findByProps({
				"data-container-row": `media docker:container:${name}`,
			});
			const button = row.findByProps({
				"data-container-destination": destination,
			});
			await act(async () => button.props.onClick());
			expect(view.location.hash, `${layoutProp}:${name}`).toBe(expectedHash);
		}

		const unlinked = await overview([dockerProvider], {
			at: "#containers",
			archive: linkedArchive,
		});
		const layout = unlinked.root.findByProps({ [layoutProp]: true });
		const bazarrRow = layout.findByProps({
			"data-container-row": "media docker:container:bazarr",
		});
		const inspectButton = bazarrRow.findByProps({
			"data-container-inspect": "media docker:container:bazarr",
		});
		await act(async () => inspectButton.props.onClick());
		expect(unlinked.location.hash).toBe("#containers");
		const openDialog = unlinked.root.find(
			({ props }) =>
				props.open === true && typeof props.onOpenChange === "function",
		);
		expect(elementText(openDialog.props.children)).toContain("bazarr");
	}

	for (const [name, expectedHash] of [
		["sonarr", "#services"],
		["radarr", "#services"],
		["sabnzbd", "#downloads"],
		["jellyfin", "#media"],
	] as const) {
		const sampleView = await overview([], { sample: true, at: "#containers" });
		const tile = sampleView.root
			.findAllByType("button")
			.find(
				(button) =>
					button.props.className === "hub-row" &&
					button.findAll((node) => node.children.includes(name)).length > 0,
			);
		if (!tile) throw new Error(`Missing sample container tile ${name}`);
		await act(async () => tile.props.onClick());
		expect(sampleView.location.hash, `sample:${name}`).toBe(expectedHash);
		expect(sampleView.fetched).not.toHaveBeenCalled();
	}
});

it("names the open organization at the top of every page unless it is the home", async () => {
	const top = async (
		organization?: { id: string; name: string },
		at = "#overview",
	) => {
		const { root } = await overview([], { organization, at });
		return root
			.findAllByProps({ className: "hub-context" })
			.map((node) => elementText(node.children as never));
	};
	for (const at of ["#overview", "#network", "#ai", "#settings"])
		expect(await top({ id: "org-1", name: "Cabin" }, at), at).toEqual([
			"Cabin",
		]);
	expect(await top({ id: "home", name: "Home" })).toEqual([]);
	expect(await top()).toEqual([]);
});

it("shows what needs you without ever asking for an AI key, in the hub and in the sample", async () => {
	const { sampleRoutines } = await import("./routines");
	const answer = {
		...sampleRoutines({ version: 1, inventory: {}, facts: [] }),
		canManage: true,
	};
	const home = async (options: Parameters<typeof overview>[1]) => {
		const { root, words, fetched } = await overview([], options);
		// So a saved key cannot change it, nor a missing one. "?agent" is how far setup got.
		expect(
			fetched.mock.calls.filter(([url]) =>
				/\/api\/ai(?!\/settings\?agent$)/.test(String(url)),
			),
		).toEqual([]);
		return {
			text: words("review-strip-title"),
			plans: root.findAll(
				({ type, props }) => type === "a" && props.href === "#ai",
			).length,
		};
	};
	const hub = await home({ answers: { "/api/routines": answer } });
	const sample = await home({ sample: true });
	for (const { text } of [hub, sample])
		expect(text).toContain("Approve or decline: restart container");
	// The example has no Hub AI to open, so it does not offer the way there.
	expect(hub.plans).toBeGreaterThan(sample.plans);
	expect(hub.text).not.toContain("Example data");
	expect(sample.text).toContain("Example data");
});

it("keeps the notice of a failed load and its retry control through a retry of the routines query alone", async () => {
	const { sampleRoutines } = await import("./routines");
	const answer = sampleRoutines({ version: 1, inventory: {}, facts: [] });
	// No routines answer: the first load fails.
	const view = await overview([]);
	const briefing = () =>
		view.root.findAll(
			({ type, props }) =>
				type === "section" &&
				/(^| )review-strip( |$)/.test(String(props.className ?? "")),
		)[0];
	const read = (node: ReactTestInstance | string): string =>
		typeof node === "string" ? node : node.children.map(read).join(" ");
	const text = () => read(briefing()).replace(/\s+/g, " ");
	const retry = () =>
		briefing()
			.findAllByType("button")
			.find(({ children }) => /^Try(ing)? again/.test(String(children[0])));
	const routines = (url: unknown) =>
		String(url).split("?")[0] === "/api/routines";
	expect(text()).toContain(
		"What needs you could not load. It will retry shortly.",
	);
	const button = retry();
	if (!button) throw new Error("no retry control");
	expect(button.children).toEqual(["Try again"]);

	// From here the routines request waits to be answered by the test.
	const elsewhere = view.fetched.getMockImplementation();
	let respond: (response: Response) => void = () => undefined;
	view.fetched.mockImplementation(async (input, init) =>
		routines(input)
			? new Promise<Response>((done) => {
					respond = done;
				})
			: (elsewhere?.(input, init) as Promise<Response>),
	);
	const before = view.fetched.mock.calls.length;
	await act(async () => button.props.onClick());
	await settled();
	// Exactly this account's routines were asked for again, and nothing else.
	expect(view.fetched.mock.calls.slice(before).map(([url]) => url)).toEqual([
		"/api/routines",
	]);
	// While it waits the failure stays, with the same mounted control, and nothing claims a first load.
	expect(retry()).toBe(button);
	expect(button.children).toEqual(["Trying again…"]);
	expect(button.props["aria-busy"]).toBe(true);
	expect(text()).toContain("What needs you could not load. Trying again…");
	expect(text()).not.toContain("Loading what needs you");

	await act(async () =>
		respond(Response.json({ error: "Not here" }, { status: 500 })),
	);
	await settled();
	expect(retry()).toBe(button);
	expect(button.children).toEqual(["Try again"]);
	expect(button.props["aria-busy"]).toBeUndefined();
	expect(text()).toContain(
		"What needs you could not load. It will retry shortly.",
	);

	await act(async () => button.props.onClick());
	await settled();
	expect(retry()).toBe(button);
	await act(async () => respond(Response.json(answer)));
	await settled();
	expect(view.words("review-strip-title")).toContain(
		"Approve or decline: restart container",
	);
	expect(view.pageText()).not.toContain("What needs you could not load");
	expect(retry()).toBeUndefined();
});

it("tells one story on the sample overview and asks no server for it", async () => {
	const { pageText, words, fetched } = await overview([], { sample: true });
	// Nothing is wrong in the example, but a proposal waits, so it is not all clear.
	expect(words("review-strip-title")).toContain("Approve or decline");
	expect(words("review-strip-title")).not.toContain("All clear");
	const text = pageText().replace(/\s+/g, " ");
	expect(text).toContain("12 containers");
	expect(text).toContain("18.4 TB of 32 TB");
	expect(text).toMatch(/58 ?%/);
	expect(text).toContain("Planet Earth III");
	expect(text).not.toMatch(
		/Example\.Show|91 ?%|exited|stalled|not reported by Docker/i,
	);
	expect(fetched).not.toHaveBeenCalled();
});

it("shows the storage device the briefing means, never another device with a problem", async () => {
	type Hosts = NonNullable<
		NonNullable<Props["privateArchive"]>["inventory"]["hosts"]
	>;
	const laptop = {
		id: "laptop",
		name: "Old laptop",
		role: "Laptop",
		ip: "192.0.2.20",
		status: "offline",
	};
	const attic = {
		id: "attic",
		name: "Attic box",
		role: "NAS",
		ip: "192.0.2.10",
		status: "online",
	};
	const cellar = {
		id: "cellar",
		name: "Cellar box",
		role: "File server",
		ip: "192.0.2.11",
		status: "online",
	};
	const { composeBriefing, storageProblems } = await import(
		"#/lib/routines/catalog"
	);
	const shown = async (hosts: Hosts, providers: Provider[] = []) => {
		const archive = { version: 1 as const, inventory: { hosts }, facts: [] };
		const view = await overview(providers, { archive });
		return {
			card: view.storageText(),
			told:
				composeBriefing([], storageProblems(providers, archive)).storage ?? [],
		};
	};
	// Nothing wrong with storage, whatever order the devices have and with nothing recorded about drives.
	for (const hosts of [
		[laptop, attic],
		[attic, laptop],
	]) {
		const { card, told } = await shown(hosts);
		expect(card).toContain("Attic box");
		expect(card).not.toContain("Check storage");
		expect(told).toEqual([]);
	}
	for (const status of ["degraded", "offline"])
		for (const hosts of [
			[laptop, attic, { ...cellar, status }],
			[{ ...cellar, status }, attic, laptop],
		]) {
			const { card, told } = await shown(hosts);
			expect(card).toContain("Cellar box");
			expect(card).toContain("Check storage");
			expect(told).toEqual([expect.stringContaining("Cellar box")]);
		}
	// Solved again: the one with drives has the most to show.
	const solved = await shown([
		cellar,
		{ ...attic, drives: [{ bay: "01", status: "healthy" }] },
	]);
	expect(solved.card).toContain("Attic box");
	expect(solved.card).not.toContain("Check storage");
	expect(solved.told).toEqual([]);
	// A live reading of the NAS at 192.0.2.10 counts like a record, for the card as for the briefing.
	const pool = (status: string) => [
		connection("synology", "Attic", {
			items: [
				{
					id: "p",
					name: "Pool 1",
					kind: "drive",
					status,
					labels: { type: "pool" },
				},
			],
		}),
	];
	const full = { ...cellar, drives: [{ bay: "01", status: "healthy" }] };
	for (const status of ["Repairing", "Faulted", "Removed", "Degraded"]) {
		const { card, told } = await shown([full, attic], pool(status));
		expect(card, status).toContain("Attic box");
		expect(card, status).toContain("Check storage");
		expect(told, status).toEqual([expect.stringContaining("Pool 1")]);
	}
	const well = await shown([full, attic], pool("Normal"));
	expect(well.card).toContain("Cellar box");
	expect(well.card).not.toContain("Check storage");
	expect(well.told).toEqual([]);
	// A device is a storage device to both when a NAS connection is at its address.
	const mini = { ...attic, role: "Mini PC", status: "offline" };
	const down = await shown([mini], pool("Normal"));
	expect(down.card).toContain("Check storage");
	expect(down.told).toEqual([expect.stringContaining("Attic box")]);
	// Without a storage device there is no storage card at all.
	expect((await shown([laptop])).card).toBe("");
});
/** Long enough for a lazy screen to load and for history to match what is on screen. */
const settled = async () => {
	for (let i = 0; i < 5; i++)
		await act(async () => {
			await new Promise((done) => setTimeout(done, 10));
		});
};
type View = Awaited<ReturnType<typeof overview>>;
const surfaceDepth = ({ history }: View) =>
	history.location.state.hubSurface?.depth ?? 0;
/** The workspace dialog, told from the other dialogs by the line under its title. */
const dialogRoot = ({ root }: View) =>
	root.find(
		({ props }) =>
			"open" in props &&
			typeof props.onOpenChange === "function" &&
			/stay in this tab|Signed-in workspace|in-app activity/.test(
				elementText(props.children),
			),
	);
const travel = async ({ history }: View, by: "back" | "forward") => {
	await act(async () => history[by]());
	await settled();
};
const named = (root: ReactTestInstance, name: string) => {
	const button = root
		.findAllByType("button")
		.find(
			({ props }) =>
				props["aria-label"] === name ||
				elementText(props.children).trim() === name,
		);
	if (!button) throw new Error(`no button ${name}`);
	return button;
};
type DialogContentProps = {
	children?: ReactNode;
	onOpenAutoFocus?: () => void;
	onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
};
function dialogProps<T extends { children?: ReactNode }>(
	view: View,
	matches: (props: T) => boolean,
	root = dialogRoot(view),
) {
	let found: T | undefined;
	const visit = (node: ReactNode): void => {
		if (found) return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (!isValidElement<T>(node)) return;
		if (matches(node.props)) found = node.props;
		else visit(node.props.children);
	};
	visit(root.props.children);
	if (!found) throw new Error("dialog content not found");
	return found;
}
const dialogContent = (view: View) =>
	dialogProps<DialogContentProps>(view, (props) => !!props.onOpenAutoFocus);
type SearchInputProps = {
	children?: ReactNode;
	type?: string;
	value?: string;
	"aria-label"?: string;
	onChange?: (event: { target: { value: string } }) => void;
};
const searchInput = (view: View) =>
	dialogProps<SearchInputProps>(
		view,
		(props) =>
			props.type === "search" && props["aria-label"] === "Search dashboard",
	);

it("closes only the open dialog on browser Back, and opens it again on Forward", async () => {
	// Each dialog loads when it is first opened. Loaded here, a slow computer cannot fail the test.
	await Promise.all([
		import("./add-device"),
		import("./add-service"),
		import("./notifications"),
		import("./route-setup"),
	]);
	for (const [sample, at, opener, title] of [
		[true, "#devices", "Add device", "Add device"],
		[true, "#devices", "Search dashboard", "Search dashboard"],
		[true, "#devices", "Notifications", "Notifications"],
		[false, "#services", "Add app", "Add app"],
		[false, "#network", "Add network appliance", "Add network appliance"],
		[true, "#containers", "Link container", "Link container"],
		[true, "#services", "Add app", "Add app"],
		[false, "#network", "Add private address", "Private route setup"],
	] as const) {
		const view = await overview([], { sample, at });
		const { href } = view.history.location;
		await act(async () => named(view.root, opener).props.onClick());
		await settled();
		expect(dialogRoot(view).props.open, opener).toBe(true);
		expect(surfaceDepth(view), opener).toBe(1);

		await travel(view, "back");
		expect(dialogRoot(view).props.open, opener).toBe(false);
		expect(surfaceDepth(view), opener).toBe(0);

		await travel(view, "forward");
		expect(dialogRoot(view).props.open, opener).toBe(true);
		expect(elementText(dialogRoot(view).props.children)).toContain(title);

		// Closing it in the hub steps back over its entry, so none is left to press through.
		await act(async () => dialogRoot(view).props.onOpenChange(false));
		await settled();
		expect(dialogRoot(view).props.open, opener).toBe(false);
		expect(surfaceDepth(view), opener).toBe(0);
		expect(view.history.location.href, opener).toBe(href);
	}
});

it.each([
	402, 820, 1279,
])("collapses Ask at %i px before the page changes or goes back, and keeps the conversation", async (narrow) => {
	const open = async (width: number) => {
		const view = await overview([], { sample: true, at: "#devices", width });
		await act(async () =>
			view.root.findByProps({ className: "ask-launcher-open" }).props.onClick(),
		);
		const draft = () =>
			view.root.find(
				({ type, props }) =>
					type === "input" && props["aria-label"] === "Your question",
			);
		// The conversation is its own chunk.
		await vi.waitFor(async () => {
			await settled();
			draft();
		});
		await act(async () =>
			draft().props.onChange({ target: { value: "half a question" } }),
		);
		const shown = () =>
			!view.root.find(
				({ type, props }) =>
					type === "section" && props.className === "ask-drawer",
			).props.hidden;
		expect(shown()).toBe(true);
		return { view, draft, shown };
	};
	const { view, draft, shown } = await open(narrow);
	const { href } = view.history.location;
	expect(surfaceDepth(view)).toBe(1);
	await travel(view, "back");
	expect(shown()).toBe(false);
	expect(surfaceDepth(view)).toBe(0);
	expect(view.history.location.href).toBe(href);
	expect(draft().props.value).toBe("half a question");
	await travel(view, "forward");
	expect(shown()).toBe(true);

	// The next page takes the place of the panel in the history: one Back leads to the page before.
	const { length } = view.history;
	await act(async () => named(view.root, "Media").props.onClick());
	await settled();
	expect(shown()).toBe(false);
	expect(view.history.location.hash).toBe("#media");
	expect(view.history.length).toBe(length);
	expect(draft().props.value).toBe("half a question");
	await travel(view, "back");
	expect(view.history.location.href).toBe(href);
	expect(surfaceDepth(view)).toBe(0);

	// Beside the page it stays open and has no part in the history.
	const wide = await open(1280);
	expect(surfaceDepth(wide.view)).toBe(0);
	await act(async () => named(wide.view.root, "Media").props.onClick());
	await settled();
	expect(wide.shown()).toBe(true);
	expect(wide.draft().props.value).toBe("half a question");
});

it("adds a device by shortcut from a device's own page", async () => {
	const [host] = sampleArchive.inventory.hosts ?? [];
	const at = `#${deviceDetailHash(host.id, "devices")}`;
	const view = await overview([], { sample: true, at });
	const hotkeys = view.root.findByType(WorkspaceHotkeys).props;
	expect(hotkeys.addLabel).toBe("Add device");
	await act(async () => hotkeys.onAdd());
	await settled();
	expect(dialogRoot(view).props.open).toBe(true);
	expect(elementText(dialogRoot(view).props.children)).toContain("Add device");
});

it("finds a page by the name it had before", async () => {
	const view = await overview([], { sample: true, at: "#devices" });
	await act(async () => named(view.root, "Search dashboard").props.onClick());
	await settled();
	await act(async () =>
		searchInput(view).onChange?.({ target: { value: "Services" } }),
	);
	const text = elementText(dialogRoot(view).props.children);
	expect(text).toContain("Apps");
	expect(text).not.toContain("No results");
});

it.each([
	["network", "Add network appliance", "Network"],
	["containers", "Link container", "Containers"],
	["services", "Add app", "Apps"],
	["devices", "Add device", "Devices"],
])("keeps %s add actions and shortcuts aligned with the current page and access", async (page, label, source) => {
	const at = `#${page}`;
	const view = await overview([], { at });
	expect(named(view.root, label).props["aria-keyshortcuts"]).toBe(
		"Alt+Shift+A",
	);
	const hotkeys = view.root.findByType(WorkspaceHotkeys).props;
	expect(hotkeys.addLabel).toBe(label);
	await act(async () => hotkeys.onAdd());
	await settled();
	const text = elementText(dialogRoot(view).props.children);
	expect(text).toContain(label);
	expect(text).toContain(`Close to return to ${source}`);
	const form = dialogProps<{ children?: ReactNode; onSaved?: unknown }>(
		view,
		(props) => !!props.onSaved,
	);
	if (page === "network" || page === "devices") {
		expect(form).toHaveProperty(
			"initialProfile",
			page === "network" ? "network" : undefined,
		);
	} else {
		expect(form).toHaveProperty("linkContainer", page === "containers");
	}
	const member = await overview([], { at, role: "user" });
	expect(member.buttonTexts()).not.toContain(label);
	expect(
		member.root.findByType(WorkspaceHotkeys).props.addLabel,
	).toBeUndefined();
});

it("takes one wizard step back per browser Back, keeps what was typed, and never submits on Forward", async () => {
	const focus = vi.fn();
	let stepChanged = () => {};
	vi.stubGlobal(
		"MutationObserver",
		class {
			constructor(changed: () => void) {
				stepChanged = changed;
			}
			observe() {}
			disconnect() {}
		},
	);
	let root: ReactTestInstance | undefined;
	// The hub reads the step bar and presses the wizard's own Back, as a browser shows them.
	const wizard = {
		querySelectorAll: (selector: string) =>
			(root as ReactTestInstance)
				.findAll(({ type, props }) =>
					selector.includes("li")
						? type === "li" && "aria-current" in props
						: type === "button" && props.type === "button",
				)
				.map(({ props }) => ({
					textContent: elementText(props.children),
					getAttribute: (name: string) => props[name] ?? null,
					click: () => props.onClick(),
				})),
	};
	const view = await overview([], {
		sample: true,
		at: "#welcome",
		createNodeMock: ({ type, props }) => {
			const { children, "aria-label": label } = props as Record<string, never>;
			if (type === "section" && label === "Add device demo") return wizard;
			if (type === "button" && elementText(children).trim() === "Add device")
				return { focus };
			return null;
		},
	});
	root = view.root;
	const shows = (text: string) => view.pageText().includes(text);
	const nameField = () =>
		view.root.find(
			({ type, props }) => type === "input" && props.name === "name",
		);
	const next = async () => {
		await act(async () =>
			view.root
				.findByType("form")
				.props.onSubmit({ preventDefault() {}, stopPropagation() {} }),
		);
		await settled();
		stepChanged();
		await settled();
	};

	await act(async () => named(view.root, "Add device").props.onClick());
	await settled();
	expect(shows("Device details")).toBe(true);
	await act(async () =>
		nameField().props.onChange({ target: { value: "Proof NAS" } }),
	);
	await next();
	expect(shows("Choose a hostname")).toBe(true);
	expect(surfaceDepth(view)).toBe(2);
	await next();
	expect(shows("Review setup")).toBe(true);
	expect(surfaceDepth(view)).toBe(3);

	await travel(view, "back");
	expect(shows("Choose a hostname")).toBe(true);
	await travel(view, "forward");
	expect(shows("Choose a hostname")).toBe(true);
	expect(surfaceDepth(view)).toBe(2);
	await travel(view, "back");
	expect(shows("Device details")).toBe(true);
	expect(nameField().props.value).toBe("Proof NAS");

	await travel(view, "back");
	expect(shows("Device details")).toBe(false);
	expect(surfaceDepth(view)).toBe(0);
	expect(focus).toHaveBeenCalledTimes(1);

	// Dismissed for good: the wizard starts over without the earlier input.
	await travel(view, "forward");
	expect(nameField().props.value).not.toBe("Proof NAS");
	expect(view.fetched).not.toHaveBeenCalled();
});

it("keeps hotkey dialogs focused on main instead of stale navigation or portal controls", async () => {
	class TestElement {
		isConnected = true;
		closest(_selector: string): TestElement | null {
			return null;
		}
	}
	class TestHTMLElement extends TestElement {
		focus = vi.fn();
	}
	const main = new TestHTMLElement();
	const navigation = new TestHTMLElement();
	navigation.closest = (selector) =>
		selector === "button" ? navigation : null;
	vi.stubGlobal("Element", TestElement);
	vi.stubGlobal("HTMLElement", TestHTMLElement);
	const view = await overview([], {
		sample: true,
		at: "#devices",
		createNodeMock: ({ type }) => (type === "main" ? main : null),
	});
	const capture = (target: TestElement) =>
		view.root
			.findByProps({ className: "anchor-hub" })
			.props.onClickCapture({ target });
	const hotkey = async () => {
		Object.assign(document, { activeElement: main });
		await act(async () =>
			view.root.findByType(WorkspaceHotkeys).props.onSearch(),
		);
		await settled();
		dialogContent(view).onOpenAutoFocus?.();
	};
	const close = async () => {
		const closeFocus = dialogContent(view).onCloseAutoFocus;
		await act(async () => dialogRoot(view).props.onOpenChange(false));
		closeFocus?.({ preventDefault() {} });
		await settled();
	};

	const clicked = new TestElement();
	clicked.closest = () => navigation;
	capture(clicked);
	await act(async () => named(view.root, "Media").props.onClick());
	expect(main.focus).toHaveBeenCalledTimes(1);
	await hotkey();
	await close();
	expect(navigation.focus).not.toHaveBeenCalled();
	expect(main.focus).toHaveBeenCalledTimes(2);

	const portalButton = new TestHTMLElement();
	portalButton.closest = (selector) =>
		selector === "button" || selector === ".hub-dialog" ? portalButton : null;
	capture(portalButton);
	await hotkey();
	await close();
	expect(portalButton.focus).not.toHaveBeenCalled();
	expect(main.focus).toHaveBeenCalledTimes(3);
});

it("keeps an open Search query across repeated hotkeys and resets only a new opening", async () => {
	const view = await overview([], { sample: true, at: "#devices" });
	const hotkeys = () => view.root.findByType(WorkspaceHotkeys).props;
	await act(async () => hotkeys().onSearch());
	await settled();
	expect(searchInput(view).value).toBe("");
	await act(async () =>
		searchInput(view).onChange?.({ target: { value: "nas" } }),
	);
	expect(searchInput(view).value).toBe("nas");

	await act(async () => hotkeys().onSearch());
	await settled();
	expect(searchInput(view).value).toBe("nas");
	await act(async () => hotkeys().onHelp());
	await settled();
	expect(searchInput(view).value).toBe("nas");

	await act(async () => dialogRoot(view).props.onOpenChange(false));
	await settled();
	await act(async () => hotkeys().onSearch());
	await settled();
	expect(searchInput(view).value).toBe("");
});

it("opens only the card that a direct Connections link names", async () => {
	const cards = Object.fromEntries(
		["Hallway", "Series"].map((name) => {
			const details = { open: false };
			return [
				name,
				{
					details,
					scrollIntoView: vi.fn(),
					focus: vi.fn(),
					querySelector: (selector: string) =>
						selector === "details" ? details : null,
				},
			];
		}),
	);
	const view = await overview(
		[connection("pihole", "Hallway"), connection("sonarr", "Series")],
		{
			at: "#connections/series",
			createNodeMock: ({ type, props }) =>
				type === "section"
					? (cards[(props as Record<string, string>)["aria-label"]] ?? null)
					: null,
		},
	);
	// The Connections screen is its own chunk, so it can land after the first paint.
	await vi.waitFor(async () => {
		await act(async () => {
			await new Promise((done) => setTimeout(done, 5));
		});
		expect(cards.Series.focus).toHaveBeenCalledOnce();
	});
	expect(
		view.root.findAll(
			({ type, props }) => type === "section" && props["aria-label"] in cards,
		),
	).toHaveLength(2);
	expect(cards.Series.details.open).toBe(true);
	expect(cards.Series.scrollIntoView).toHaveBeenCalledOnce();
	expect(cards.Hallway.details.open).toBe(false);
	expect(cards.Hallway.focus).not.toHaveBeenCalled();
});

it("exposes saved Hub connections on signed-in empty Overview even with existing facts, preserving auth and no passive discovery", async () => {
	const archive: Props["privateArchive"] = {
		version: 1,
		inventory: {
			domain: "home.example",
			hosts: [],
			services: [],
		},
		facts: sampleArchive.facts,
	};
	const savedConnections = [
		{
			...connection("technitium", "Technitium DNS", {
				items: [
					{
						id: "dns:nas.home.example",
						name: "nas.home.example",
						kind: "dns" as const,
						status: "local",
						detail: "192.168.1.10",
					},
				],
			}),
			schedule: {
				intervalMinutes: 15 as const,
				nextAt: new Date().toISOString(),
				failures: 0,
			},
		},
		connection("caddy", "Caddy", {
			items: [
				{
					id: "route:nas.home.example",
					name: "nas.home.example",
					kind: "route" as const,
					status: "enabled",
					detail: "https://192.168.1.42:9443",
				},
			],
		}),
		connection("tailscale", "Tailscale", {
			items: [
				{
					id: "device:nas",
					name: "nas",
					kind: "device" as const,
					status: "online",
				},
			],
		}),
	];

	const { sampleRoutines } = await import("./routines");
	const routinesAnswer = {
		...sampleRoutines(archive),
		canManage: true,
	};
	const adminView = await overview(savedConnections, {
		archive,
		answers: { "/api/routines": routinesAnswer },
	});
	const hubConnectionsText = adminView.words("network-adapters");
	expect(hubConnectionsText).toContain("Hub connections");
	expect(hubConnectionsText).toContain("Technitium DNS");
	expect(hubConnectionsText).toContain("Caddy");
	expect(hubConnectionsText).toContain("Tailscale");
	expect(hubConnectionsText).toContain("Connection checks · Every 15 minutes");
	expect(hubConnectionsText).toContain("Automatic connection checks off");

	// Existing facts stay visible and inspectable.
	expect(adminView.pageText()).toContain("Operational notes");
	expect(adminView.pageText()).toContain("Private media route");

	// Admin links reach saved connection cards and View network opens #network.
	const links = adminView
		.card("network-adapters")
		.findAllByType("a")
		.map((anchor) => anchor.props.href);
	expect(links).toEqual([
		"#connections/technitium%20dns",
		"#connections/caddy",
		"#connections/tailscale",
	]);

	// No passive discovery probes or writes occurred.
	for (const [url, init] of adminView.fetched.mock.calls) {
		expect(init?.method ?? "GET").toBe("GET");
		expect(String(url)).not.toMatch(/\/discover|\/scan/i);
	}

	// The briefing leads; the empty-overview cards follow.
	const sections = adminView.root.findAll(
		({ type, props }) =>
			type === "section" &&
			(String(props.className ?? "").includes("hub-empty-workspace") ||
				props["aria-labelledby"] === "network-adapters" ||
				props["aria-labelledby"] === "review-strip-title"),
	);
	const order = sections.map((node) => {
		if (String(node.props.className ?? "").includes("hub-empty-workspace"))
			return "inventory";
		if (node.props["aria-labelledby"] === "network-adapters")
			return "connections";
		return "briefing";
	});
	expect(order).toEqual(["briefing", "inventory", "connections"]);

	// In-card Add device button opens Add device dialog.
	const emptyCard = adminView.root.find(
		({ type, props }) =>
			type === "section" &&
			String(props.className ?? "").includes("hub-empty-workspace"),
	);
	const addBtn = emptyCard
		.findAllByType("button")
		.find((btn) => elementText(btn.props.children).trim() === "Add device");
	if (!addBtn) throw new Error("Missing empty-overview Add device CTA");
	await act(async () => addBtn.props.onClick());
	await settled();
	expect(dialogRoot(adminView).props.open).toBe(true);
	expect(elementText(dialogRoot(adminView).props.children)).toContain(
		"Add device",
	);

	// View network navigates to #network.
	await adminView.press("network-adapters", /View network/);
	expect(adminView.location.hash).toBe("#network");

	// Non-admin member still sees saved Hub connections and existing facts, with no admin links or actions.
	const memberView = await overview(savedConnections, {
		archive,
		role: "user",
	});
	expect(memberView.words("network-adapters")).toContain("Technitium DNS");
	expect(memberView.words("network-adapters")).toContain("Caddy");
	expect(memberView.card("network-adapters").findAllByType("a")).toEqual([]);
	expect(memberView.pageText()).toContain("Private media route");
	expect(memberView.buttonTexts()).not.toContain("Add device");
	expect(memberView.buttonTexts()).not.toContain("Connect optional sources");
});

it("shows one Ask button on every page, and what needs you before the storage, network, services, playback and downloads cards on Overview", async () => {
	const { sampleRoutines } = await import("./routines");
	const routinesAnswer = {
		...sampleRoutines(sampleArchive),
		canManage: true,
	};
	const checkOrder = async (sample: boolean) => {
		const view = await overview(
			[
				connection("plex", "Plex", { items: [film] }),
				connection("sabnzbd", "Sab", { items: [transfer] }),
			],
			{ sample, answers: { "/api/routines": routinesAnswer } },
		);
		const markers = view.root.findAll(
			({ type, props }) =>
				type === "section" &&
				(String(props.className ?? "").includes("storage-panel") ||
					String(props.className ?? "").includes("hub-traffic") ||
					props["aria-labelledby"] === "traffic-heading" ||
					String(props.className ?? "").includes("hub-services") ||
					String(props.className ?? "").includes("hub-playing") ||
					props["aria-labelledby"] === "overview-playing" ||
					String(props.className ?? "").includes("hub-queue") ||
					props["aria-labelledby"] === "overview-downloads" ||
					props["aria-labelledby"] === "review-strip-title"),
		);
		const labels = markers.map((node) => {
			const cls = String(node.props.className ?? "");
			const labelledBy = node.props["aria-labelledby"];
			if (cls.includes("storage-panel")) return "storage";
			if (cls.includes("hub-traffic") || labelledBy === "traffic-heading")
				return "network";
			if (cls.includes("hub-services")) return "services";
			if (cls.includes("hub-playing") || labelledBy === "overview-playing")
				return "playback";
			if (cls.includes("hub-queue") || labelledBy === "overview-downloads")
				return "downloads";
			return "briefing";
		});
		expect(labels, sample ? "sample" : "signed-in").toEqual([
			"briefing",
			"storage",
			"network",
			"services",
			"playback",
			"downloads",
		]);
		expect(
			view.root.findAllByProps({ "aria-labelledby": "review-strip-title" }),
		).toHaveLength(1);
		// The button stays in its shared place, outside the page itself.
		expect(
			view.root
				.findByProps({ className: "hub-body" })
				.findAllByProps({ className: "ask-launcher" }),
		).toHaveLength(0);
	};

	await checkOrder(false);
	await checkOrder(true);

	for (const at of ["#overview", "#devices", "#review", "#more", "#settings"])
		expect(
			(await overview([], { at })).root.findAllByProps({
				className: "ask-launcher",
			}),
			at,
		).toHaveLength(1);
});

it("puts an unfinished setup guide first on Overview, above the briefing, with an empty and a filled inventory", async () => {
	const { sampleRoutines } = await import("./routines");
	const empty: Props["privateArchive"] = {
		version: 1,
		inventory: { domain: "home.example", hosts: [], services: [] },
		facts: [],
	};
	for (const [archive, firstCard] of [
		[empty, "inventory"],
		[sampleArchive, "storage"],
	] as const) {
		const view = await overview([], {
			archive,
			answers: {
				"/api/routines": { ...sampleRoutines(archive), canManage: true },
				// Setup is off and has no outcome: unfinished, and it does not open by itself.
				"/api/setup": {
					enabled: false,
					goals: [],
					outcome: null,
					updatedAt: null,
				},
			},
		});
		const labels = view.root
			.findAll(({ type, props }) => {
				const cls = String(props.className ?? "");
				return (
					type === "section" &&
					(props["aria-labelledby"] === "setup-summary" ||
						props["aria-labelledby"] === "review-strip-title" ||
						cls.includes("hub-empty-workspace") ||
						cls.includes("storage-panel"))
				);
			})
			.map((node) => {
				const cls = String(node.props.className ?? "");
				if (node.props["aria-labelledby"] === "setup-summary") return "guide";
				if (node.props["aria-labelledby"] === "review-strip-title")
					return "briefing";
				return cls.includes("hub-empty-workspace") ? "inventory" : "storage";
			});
		expect(labels, firstCard).toEqual(["guide", "briefing", firstCard]);
		expect(view.words("setup-summary"), firstCard).toContain(
			"Finish connecting your hub",
		);
	}
});

it("marks storage warnings to stay in view, and has no widget that could hide what needs you", async () => {
	const view = await overview([], {
		archive: {
			version: 1,
			inventory: {
				hosts: [
					{
						id: "nas",
						name: "Example NAS",
						role: "NAS",
						ip: "192.0.2.10",
						volumes: [{ name: "Volume 1", state: "Degraded" }],
						drives: [
							{ bay: "1", status: "healthy" },
							{ bay: "2", status: "Failed" },
						],
					},
				],
			},
			facts: [],
		},
	});
	const widget = (id: string) =>
		view.root.find(({ props }) => props["data-widget-id"] === id);
	const urgent = (id: string) =>
		widget(id).findAll(
			({ type, props }) => typeof type === "string" && props["data-urgent"],
		);
	// The status, bay 2 and the volume on the card, and the row in the device list.
	expect(urgent("storage")).toHaveLength(3);
	expect(urgent("devices")).toHaveLength(1);

	for (const edit of view.root.findAll(
		({ type, props }) =>
			type === "button" && props["aria-label"] === "Edit layout",
	))
		act(() => edit.props.onClick());
	const heights = (id: string) =>
		widget(id).findAll(
			({ props }) => props["data-height-option"] !== undefined,
		);
	expect(heights("storage")).toHaveLength(3);
	expect(
		view.root.findAll(({ props }) => props["data-widget-id"] === "briefing"),
	).toHaveLength(0);
	const strip = view.root.findAll(({ props }) =>
		String(props.className ?? "").startsWith("review-strip"),
	);
	expect(strip.length).toBeGreaterThan(0);
});

it("keeps the Ask button and the open workspace from Overview to Devices and back to Overview", async () => {
	const { sampleRoutines } = await import("./routines");
	const view = await overview([], {
		sample: true,
		answers: { "/api/routines": sampleRoutines(sampleArchive) },
	});
	/** The question in the Ask dialog, which this renderer never paints. */
	const draft = () => {
		const bar = view.root.findByType(HubAssistantBar);
		const dialog = bar.find(
			({ props }) =>
				"open" in props && typeof props.onOpenChange === "function",
		);
		return dialogProps<{
			children?: ReactNode;
			draftValue?: string;
			onDraftChange?: (value: string) => void;
		}>(view, (props) => !!props.onDraftChange, dialog);
	};
	await act(async () => draft().onDraftChange?.("Why is bay 3"));
	expect(draft().draftValue).toBe("Why is bay 3");
	for (const hash of ["#devices", "#overview"]) {
		await act(async () => view.history.push(`/${hash}`));
		await settled();
		expect(draft().draftValue, hash).toBe("Why is bay 3");
	}
	// The page a prepared question named goes with that page.
	await act(async () => draft().onDraftChange?.("On Overview: Why is bay 3"));
	await act(async () => view.history.push("/#network"));
	await settled();
	expect(draft().draftValue).toBe("Why is bay 3");

	const launcher = () =>
		view.root.find(
			({ type, props }) => type === "div" && props.className === "ask-launcher",
		);
	const open = () =>
		view.root.find(
			({ type, props }) =>
				type === "button" && props.className === "ask-launcher-open",
		);
	const workspace = () =>
		view.root.findAll(
			({ type, props }) =>
				type === "section" && props.className === "ask-drawer",
		);
	expect(launcher().props.hidden).toBe(false);
	expect(workspace()).toHaveLength(0);
	await act(async () => open().props.onClick());
	await settled();
	// The workspace is on screen and the button is out of its way.
	expect(workspace()).toHaveLength(1);
	expect(workspace()[0].props.hidden).toBe(false);
	expect(launcher().props.hidden).toBe(true);
	expect(view.pageText()).toContain("Example conversation.");
	expect(view.pageText()).toContain("No AI model is used");
	const drawerButton = (label: string) => {
		const button = workspace()[0]
			.findAllByType("button")
			.find(
				(node) =>
					node.props["aria-label"] === label || node.children.includes(label),
			);
		if (!button) throw new Error(`Missing drawer button ${label}`);
		return button;
	};
	vi.stubGlobal("window", {
		...window,
		matchMedia: (query: string) => ({
			matches: query === "(prefers-reduced-motion: reduce)",
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		}),
	});
	await act(async () =>
		drawerButton("Is anything wrong right now?").props.onClick(),
	);
	await settled();
	expect(view.pageText()).toContain("Checked 3 example readings");
	expect(view.pageText()).toContain("Media pool");
	expect(view.pageText()).toContain("5m old");
	await act(async () =>
		drawerButton("Give Jellyfin a private address").props.onClick(),
	);
	await settled();
	expect(view.pageText()).toContain("New private address");
	const form = workspace()[0]
		.findAllByType("form")
		.find(
			(node) =>
				node.findAll((child) => child.children.includes("New private address"))
					.length > 0,
		);
	if (!form) throw new Error("Missing sample Hub AI drawer form");
	await act(async () => form.props.onSubmit({ preventDefault() {} }));
	await settled();
	expect(view.pageText()).toContain("2 changes wait for you");
	expect(view.pageText()).toContain("Add watch.home.example");
	await act(async () =>
		drawerButton("Approve watch.home.example in the example").props.onClick(),
	);
	expect(view.pageText()).toContain("Approved in the example");
	expect(view.pageText()).toContain("No real change was made.");
	expect(view.fetched).not.toHaveBeenCalled();
	const conversation = workspace()[0];

	// Only Overview has the briefing, so it tells the two pages apart.
	for (const [hash, briefings] of [
		["#devices", 0],
		["#overview", 1],
	] as const) {
		await act(async () => view.history.push(`/${hash}`));
		await settled();
		expect(
			view.root.findAll(
				({ type, props }) =>
					type === "section" &&
					props["aria-labelledby"] === "review-strip-title",
			),
			hash,
		).toHaveLength(briefings);
		// The same workspace, not a new one, on every page.
		expect(workspace()[0], hash).toBe(conversation);
	}

	// Collapsed, it stays in the page and the button leads back to it.
	const collapse = conversation.find(
		({ type, props }) => type === "button" && props["aria-expanded"] === true,
	);
	await act(async () => collapse.props.onClick());
	expect(workspace()[0]).toBe(conversation);
	expect(conversation.props.hidden).toBe(true);
	expect(launcher().props.hidden).toBe(false);
	expect(open().props["aria-label"]).toMatch(
		/^Ask Ancharr(, \d+ things? needs? you)?, back to the open conversation$/,
	);
	await act(async () => open().props.onClick());
	expect(workspace()[0]).toBe(conversation);
	expect(conversation.props.hidden).toBe(false);
	// One button on the page, as before.
	expect(
		view.root.findAll(
			({ type, props }) => type === "div" && props.className === "ask-launcher",
		),
	).toHaveLength(1);
});

it("keeps Technitium and Caddy reachable from Overview regardless of inventory order and routes to Network", async () => {
	const base = sampleArchive.inventory.services ?? [];
	const byId = new Map(base.map((item) => [item.id, item]));
	const technitium = byId.get("technitium");
	const caddy = byId.get("caddy");
	if (!technitium || !caddy)
		throw new Error("Expected Technitium and Caddy in sampleArchive");
	const others = base.filter(
		(item) => item.id !== "technitium" && item.id !== "caddy",
	);

	// 1. Unit assertions across orderings and lookalike non-network services.
	const tailOrder = [...others, technitium, caddy];
	const tailPick = overviewServices(tailOrder, 6);
	expect(tailPick).toHaveLength(6);
	expect(tailPick.map((s) => s.id)).toContain("technitium");
	expect(tailPick.map((s) => s.id)).toContain("caddy");

	const reverseOrder = [...base].reverse();
	const reversePick = overviewServices(reverseOrder, 6);
	expect(reversePick).toHaveLength(6);
	expect(reversePick.map((s) => s.id)).toContain("technitium");
	expect(reversePick.map((s) => s.id)).toContain("caddy");

	const splitOrder = [
		...others.slice(0, 5),
		technitium,
		...others.slice(5),
		caddy,
	];
	const splitPick = overviewServices(splitOrder, 6);
	expect(splitPick).toHaveLength(6);
	expect(splitPick.map((s) => s.id)).toContain("technitium");
	expect(splitPick.map((s) => s.id)).toContain("caddy");

	const lookalikeOrder = [
		{
			id: "caddy-wiki",
			name: "Lab Wiki",
			category: "Docs",
			host: "nas",
			ip: "192.168.1.42",
			port: 8088,
			container: "caddy-wiki",
			url: "https://wiki.home.example",
		},
		...others,
		{ ...technitium, name: "Technitium DNS" },
		{ ...caddy, name: "Caddy Proxy" },
	];
	const lookalikePick = overviewServices(lookalikeOrder, 6);
	expect(lookalikePick.map((s) => s.name)).toContain("Technitium DNS");
	expect(lookalikePick.map((s) => s.name)).toContain("Caddy Proxy");

	// 2. Focused Overview destination navigation when Technitium & Caddy are at the end of inventory.
	const reorderedArchive: Props["privateArchive"] = {
		...sampleArchive,
		inventory: {
			...sampleArchive.inventory,
			services: [
				...others,
				{ ...technitium, name: "Technitium DNS" },
				{ ...caddy, name: "Caddy Proxy" },
			],
		},
	};

	for (const label of ["Technitium DNS", "Caddy Proxy"] as const) {
		const view = await overview([], { archive: reorderedArchive });
		const servicesCard = view.root.find(
			({ type, props }) =>
				type === "section" &&
				String(props.className ?? "").includes("hub-services"),
		);
		const tiles = servicesCard
			.findAllByType("button")
			.filter(
				(button) => !String(button.props.className ?? "").includes("hub-link"),
			);
		expect(tiles).toHaveLength(6);
		const target = tiles.find((button) =>
			elementText(button.props.children).includes(label),
		);
		if (!target) throw new Error(`Missing reordered Overview tile ${label}`);
		await act(async () => target.props.onClick());
		expect(view.location.hash, label).toBe("#network");
	}
});

it("restores widget layouts under the current organization and user scope", async () => {
	const organizationStorage = vi.fn(() => null);
	await overview([], {
		organization: { id: "org-a", name: "Lab" },
		storageGetItem: organizationStorage,
	});
	expect(organizationStorage).toHaveBeenCalledWith(
		"ancharr:widget-layout:v1:org-a:u",
	);

	const personalStorage = vi.fn(() => null);
	await overview([], { storageGetItem: personalStorage });
	expect(personalStorage).toHaveBeenCalledWith(
		"ancharr:widget-layout:v1:personal:u",
	);
});
