import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { type SearchQuery, searchRows } from "#/lib/inventory-search";
import { DownloadsView, type MediaConnectionsModel, Queue } from "./hub-media";
import { downloadQueueRows, downloadSearch } from "./media-model";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.parse("2030-06-01T12:00:00.000Z");
const AT = "2030-06-01T11:45:00.000Z";
const mounted: ReactTestRenderer[] = [];

beforeEach(() => {
	// Radix Switch checks `instanceof HTMLFormElement` in its mount effect under Node.
	if (typeof globalThis.HTMLFormElement === "undefined")
		vi.stubGlobal("HTMLFormElement", class HTMLFormElement {});
});
afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

/** The browser's answer to the one media query a queue asks: phones and tablets, or desktop. */
function viewport(width: number) {
	const nothing = () => undefined;
	vi.stubGlobal("window", {
		matchMedia: (query: string) => ({
			matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1]),
			addEventListener: nothing,
			removeEventListener: nothing,
		}),
		// What a signed-in request reads from a real browser window.
		addEventListener: nothing,
		removeEventListener: nothing,
		dispatchEvent: nothing,
		sessionStorage: {
			getItem: () => null,
			setItem: nothing,
			removeItem: nothing,
		},
	});
}

function text(node: ReactTestInstance | string): string {
	return typeof node === "string"
		? node
		: node.children.map((child) => text(child)).join(" ");
}
const tags = (tree: ReactTestRenderer, ...names: string[]) =>
	tree.root.findAll((node) => names.includes(String(node.type)));
const cards = (tree: ReactTestRenderer) =>
	tree.root.findAll(
		(node) => node.type === "li" && node.props["data-queue-card"],
	);
const cardNames = (tree: ReactTestRenderer) =>
	cards(tree).map((card) => text(card.findByType("strong")));
const tableNames = (tree: ReactTestRenderer) =>
	tree.root
		.findAll(
			(node) => node.type === "tr" && !/queue-head/.test(node.props.className),
		)
		.map((row) => text(row.findByType("strong")));
const button = (within: ReactTestInstance, label: string) =>
	within.find(
		(node) => node.type === "button" && node.props["aria-label"] === label,
	);
const named = (within: ReactTestInstance, words: string) =>
	within.find((node) => node.type === "button" && text(node).trim() === words);

function mount(element: React.ReactElement) {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(element);
	});
	if (!tree) throw new Error("did not mount");
	mounted.push(tree);
	return tree;
}

const statuses = ["Downloading", "Paused", "Queued"];
/** One SABnzbd connection with `count` transfers of mixed states. */
const sab = (count: number): Provider => ({
	id: "prov-sab",
	driver: "sabnzbd",
	name: "Main SABnzbd",
	baseUrl: "http://192.0.2.11:8080",
	updatedAt: AT,
	reading: {
		ok: true,
		checkedAt: AT,
		detail: `${count} items reported.`,
		items: Array.from({ length: count }, (_, index) => ({
			id: `sabnzbd:transfer:nzo-${index}`,
			name: index === 1 ? "Concert.2030.FLAC" : `Episode.${index}.1080p`,
			kind: "transfer" as const,
			status: statuses[index % statuses.length],
			detail: `${index + 1}.0 GB left`,
			progress: index === 2 ? undefined : 10 + index,
			...(index === 0 && { labels: { timeLeft: "9 min left" } }),
		})),
	},
});
const model = (count: number, isAdmin = false): MediaConnectionsModel => ({
	sample: false,
	isAdmin,
	busy: false,
	failed: false,
	notice: "",
	providers: [sab(count)],
});
const live = (count: number) =>
	mount(
		<DownloadsView
			model={model(count)}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);

it.each([
	["phone", 360],
	["phone", 402],
	["tablet", 820],
])("lists the sample queue as cards with its actions on a %s (%i px)", (_, width) => {
	viewport(width);
	const toggle = vi.fn();
	const inspect = vi.fn();
	const tree = mount(
		<Queue
			paused={["The Wild Robot"]}
			toggle={toggle}
			approved={false}
			inspect={inspect}
		/>,
	);
	// Nothing of a table is left for a screen reader, and nothing to scroll sideways.
	expect(tags(tree, "table", "thead", "tbody", "tr", "th", "td")).toEqual([]);
	const list = tree.root.findByProps({ "data-queue-cards": true });
	expect(list.type).toBe("ul");
	expect(list.props["aria-label"]).toBe("Transfers");
	expect(cardNames(tree)).toEqual(["Planet Earth III", "The Wild Robot"]);
	const [first, second] = cards(tree);
	// Every value keeps its name: the source under the title, then progress and status.
	expect(text(first)).toMatch(
		/Planet Earth III\s+SABnzbd　·　Sonarr\s+Progress\s+72\s*%\s+Status\s+12 min left/,
	);
	expect(text(second)).toMatch(/Progress\s+38\s*%\s+Status\s+Paused/);
	expect(
		second.findByProps({ className: "queue-status text-(--ancharr-warning)" }),
	).toBeDefined();
	// The title opens the details, the button pauses or resumes.
	act(() => first.findByProps({ className: "hub-row" }).props.onClick());
	expect(inspect).toHaveBeenCalledWith("Planet Earth III", [
		["Client", "SABnzbd"],
		["Manager", "Sonarr"],
		["Progress", "72%"],
		["Remaining", "12 min"],
		["Source", "Sample data"],
	]);
	const pause = button(first, "Pause Planet Earth III");
	expect(pause.props.className).toContain("min-h-11");
	act(() => pause.props.onClick());
	expect(toggle).toHaveBeenCalledWith("Planet Earth III");
	expect(button(second, "Resume The Wild Robot")).toBeDefined();
	// Two transfers are read at a glance, so no search is offered.
	expect(tree.root.findAllByProps({ "data-queue-search": true })).toEqual([]);
});

it("keeps View queue on the overview cards and the table on a desktop", () => {
	viewport(390);
	const open = vi.fn();
	const overview = mount(
		<Queue
			paused={[]}
			toggle={() => undefined}
			open={open}
			approved
			inspect={() => undefined}
		/>,
	);
	expect(cardNames(overview)).toEqual([
		"Planet Earth III",
		"The Wild Robot",
		"North Shore",
	]);
	expect(text(cards(overview)[2])).toMatch(
		/Progress\s+0\s*%\s+Status\s+Queued/,
	);
	act(() => named(cards(overview)[0], "View queue").props.onClick());
	expect(open).toHaveBeenCalledTimes(1);
	expect(
		overview.root.findAll((node) =>
			String(node.props["aria-label"] ?? "").startsWith("Pause"),
		),
	).toEqual([]);

	viewport(1280);
	const desktop = mount(
		<Queue
			paused={[]}
			toggle={() => undefined}
			approved={false}
			inspect={() => undefined}
		/>,
	);
	expect(desktop.root.findAllByProps({ "data-queue-cards": true })).toEqual([]);
	expect(tags(desktop, "th")).toHaveLength(5);
	expect(tableNames(desktop)).toEqual(["Planet Earth III", "The Wild Robot"]);
	expect(button(desktop.root, "Pause Planet Earth III")).toBeDefined();
});

it.each([
	["phone", 360],
	["tablet", 1023],
])("lists the live queue as cards that select their details on a %s (%i px)", (_, width) => {
	viewport(width);
	const tree = live(3);
	expect(tags(tree, "table", "thead", "tbody", "tr", "th", "td")).toEqual([]);
	const list = tree.root.findByProps({ "data-queue-cards": true });
	expect(list.type).toBe("ul");
	expect(list.props["aria-labelledby"]).toBe("downloads-queue-heading");
	expect(cardNames(tree)).toEqual([
		"Episode.0.1080p",
		"Concert.2030.FLAC",
		"Episode.2.1080p",
	]);
	const [first, second, third] = cards(tree);
	expect(text(first)).toMatch(
		/Episode\.0\.1080p\s+Main SABnzbd\s+·\s+SABnzbd\s+Progress\s+10\s*%\s+Status\s+Downloading\s+9 min left\s+1\.0 GB left/,
	);
	expect(text(second)).toMatch(/Status\s+Paused/);
	expect(
		second.findByProps({ className: "queue-status text-(--ancharr-warning)" }),
	).toBeDefined();
	expect(text(third)).toMatch(/Progress\s+Not reported\s+Status\s+Queued/);
	// A member only reads: no pause or resume on any card.
	expect(
		tree.root.findAll((node) =>
			/^(Pause|Resume) /.test(String(node.props["aria-label"] ?? "")),
		),
	).toEqual([]);
	// The first transfer is open; choosing another moves the details to it.
	const details = () =>
		tree.root
			.findAll((node) =>
				String(node.props["aria-label"] ?? "").startsWith(
					"Transfer details for",
				),
			)
			.map((node) => node.props["aria-label"]);
	const title = (card: ReactTestInstance) =>
		card.findByProps({ className: "hub-row" });
	expect(title(first).props["aria-pressed"]).toBe(true);
	expect(first.props["data-selected"]).toBe("true");
	expect(details()).toEqual(["Transfer details for Episode.0.1080p"]);
	act(() => title(second).props.onClick());
	expect(title(cards(tree)[1]).props["aria-pressed"]).toBe(true);
	expect(title(cards(tree)[0]).props["aria-pressed"]).toBe(false);
	expect(details()).toEqual(["Transfer details for Concert.2030.FLAC"]);
});

it("proposes a pause from a live card once the admin has allowed controls", async () => {
	viewport(390);
	const proposals: unknown[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe("/api/actions");
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (!body) return Response.json({ jobs: [] });
			if (body.action === "downloads_list_transfers")
				return Response.json({
					result: {
						connections: [
							{
								providerId: "prov-sab",
								providerName: "Main SABnzbd",
								driver: "sabnzbd",
								controlsEnabled: true,
								lastCheck: "ok",
								checkedAt: AT,
							},
						],
						transfers: [],
					},
				});
			proposals.push(body);
			return Response.json({
				job: {
					id: "11111111-1111-4111-8111-111111111111",
					action: "download_control_transfer",
					actor: "ui",
					status: "pending",
					planHash: "a".repeat(64),
					expiresAt: "2030-06-01T12:15:00.000Z",
					input: body.input,
					result: null,
					steps: [],
				},
			});
		}),
	);
	const flush = async () => {
		for (let i = 0; i < 6; i++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	};
	let tree: ReactTestRenderer | undefined;
	await act(async () => {
		tree = create(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<DownloadsView
					model={model(3, true)}
					userId="u-admin"
					onUnauthorized={() => undefined}
					inspect={() => undefined}
					onOpenRequests={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
		await flush();
	});
	if (!tree) throw new Error("did not mount");
	mounted.push(tree);
	// The saved opt-in arrives after the first paint.
	await act(flush);
	expect(tags(tree, "table", "tr", "th", "td")).toEqual([]);
	const [first, second] = cards(tree);
	expect(button(second, "Resume Concert.2030.FLAC")).toBeDefined();
	const pause = button(first, "Pause Episode.0.1080p");
	expect(pause.props.disabled).toBe(false);
	await act(async () => {
		pause.props.onClick();
		await flush();
	});
	expect(proposals).toEqual([
		{
			action: "download_control_transfer",
			input: {
				providerId: "prov-sab",
				transferId: "nzo-0",
				operation: "pause",
			},
		},
	]);
});

it.each([
	["cards", 390],
	["the table", 1280],
])("offers search and state filters only for a long live queue, on %s", (_, width) => {
	viewport(width);
	const shown = (tree: ReactTestRenderer) =>
		width < 1024 ? cardNames(tree) : tableNames(tree);
	// Eight transfers fit a glance; the ninth brings the controls.
	const short = live(8);
	expect(short.root.findAllByProps({ "data-queue-search": true })).toEqual([]);
	expect(shown(short)).toHaveLength(8);

	const tree = live(9);
	const controls = tree.root.findByProps({ "data-queue-search": true });
	const count = () => text(controls.findByType("output")).replace(/\s+/g, " ");
	expect(count()).toBe("Showing 9 of 9");
	// Only the states this queue has, each a touch-sized toggle.
	const states = controls.findAll((node) => node.props["data-queue-state"]);
	expect(states.map((node) => text(node))).toEqual([
		"All",
		"Active",
		"Paused",
		"Queued",
	]);
	for (const state of states)
		expect(state.props.className).toContain("min-h-11");
	const press = (state: string) =>
		act(() =>
			tree.root.findByProps({ "data-queue-state": state }).props.onClick(),
		);
	const type = (value: string) =>
		act(() =>
			tree.root
				.findByProps({ "data-queue-search": true })
				.findByType("input")
				.props.onChange({ target: { value } }),
		);

	press("paused");
	expect(shown(tree)).toEqual([
		"Concert.2030.FLAC",
		"Episode.4.1080p",
		"Episode.7.1080p",
	]);
	expect(count()).toBe("Showing 3 of 9");
	// Every word must match, in the title, the source or the status.
	type("EPISODE sabnzbd");
	expect(shown(tree)).toEqual(["Episode.4.1080p", "Episode.7.1080p"]);
	press("all");
	type("9 min");
	expect(shown(tree)).toEqual(["Episode.0.1080p"]);
	// The transfer whose details are open stays open while the list is narrowed.
	type("concert");
	expect(shown(tree)).toEqual(["Concert.2030.FLAC"]);
	expect(
		tree.root.findAll((node) =>
			String(node.props["aria-label"] ?? "").startsWith("Transfer details for"),
		),
	).toHaveLength(1);

	type("no such download");
	expect(shown(tree)).toEqual([]);
	expect(text(tree.root)).toContain("No downloads match this search.");
	act(() => named(tree.root, "Clear search and filters").props.onClick());
	expect(shown(tree)).toHaveLength(9);
	expect(text(tree.root)).not.toContain("No downloads match this search.");
});

it.each([
	["cards", 390],
	["the table", 1280],
])("shows exactly the rows the shared download search returns, on %s", (_, width) => {
	viewport(width);
	const tree = live(9);
	// The rows and the contract that /api/kb, Hub AI and MCP answer with.
	const rows = downloadQueueRows(model(9).providers, NOW);
	const expected = (query: SearchQuery) =>
		searchRows(downloadSearch, rows, query).rows.map(({ name }) => name);
	const shown = () => (width < 1024 ? cardNames(tree) : tableNames(tree));
	expect(shown()).toEqual(expected({}));
	expect(shown()).toHaveLength(9);
	for (const [state, search, count] of [
		["paused", "", 3],
		["queued", "episode", 3],
		["all", "sabnzbd 9 min", 1],
		["active", "concert", 0],
		["all", "", 9],
	] as const) {
		act(() =>
			tree.root.findByProps({ "data-queue-state": state }).props.onClick(),
		);
		act(() =>
			tree.root
				.findByProps({ "data-queue-search": true })
				.findByType("input")
				.props.onChange({ target: { value: search } }),
		);
		const query: SearchQuery = {
			search,
			filters:
				state === "all" ? [] : [{ field: "state", op: "eq", value: state }],
		};
		expect(shown(), `${state} "${search}"`).toEqual(expected(query));
		expect(shown()).toHaveLength(count);
	}
});

it.each([
	["cards", 390],
	["the table", 1280],
])("resets a vanished state filter and stale search across queue transitions on %s", (_, width) => {
	viewport(width);
	const shown = (tree: ReactTestRenderer) =>
		width < 1024 ? cardNames(tree) : tableNames(tree);
	const makeProvider = (count: number, itemStatuses: string[]): Provider => ({
		...sab(count),
		reading: {
			ok: true,
			checkedAt: AT,
			detail: `${count} items reported.`,
			items: Array.from({ length: count }, (_, index) => ({
				id: `sabnzbd:transfer:nzo-${index}`,
				name: index === 1 ? "Concert.2030.FLAC" : `Episode.${index}.1080p`,
				kind: "transfer" as const,
				status: itemStatuses[index % itemStatuses.length],
				detail: `${index + 1}.0 GB left`,
				progress: 10 + index,
			})),
		},
	});
	const viewFor = (count: number, itemStatuses: string[]) => (
		<DownloadsView
			model={{
				...model(count),
				providers: [makeProvider(count, itemStatuses)],
			}}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>
	);
	const tree = mount(viewFor(9, ["Downloading", "Paused", "Queued"]));
	act(() =>
		tree.root.findByProps({ "data-queue-state": "paused" }).props.onClick(),
	);
	expect(shown(tree)).toEqual([
		"Concert.2030.FLAC",
		"Episode.4.1080p",
		"Episode.7.1080p",
	]);

	// Resuming the last paused transfer removes the Paused chip while keeping >8 rows:
	// All immediately becomes active and rows + detail pane stay visible.
	act(() => tree.update(viewFor(9, ["Downloading", "Queued"])));
	expect(tree.root.findAllByProps({ "data-queue-state": "paused" })).toEqual(
		[],
	);
	expect(
		tree.root.findByProps({ "data-queue-state": "all" }).props["aria-pressed"],
	).toBe(true);
	expect(shown(tree)).toHaveLength(9);
	expect(
		tree.root.findAll((node) =>
			String(node.props["aria-label"] ?? "").startsWith("Transfer details for"),
		),
	).toHaveLength(1);

	// When paused transfers later reappear, the cleared state does not snap back to Paused.
	act(() => tree.update(viewFor(9, ["Downloading", "Paused", "Queued"])));
	expect(
		tree.root.findByProps({ "data-queue-state": "all" }).props["aria-pressed"],
	).toBe(true);
	expect(
		tree.root.findByProps({ "data-queue-state": "paused" }).props[
			"aria-pressed"
		],
	).toBe(false);
	expect(shown(tree)).toHaveLength(9);

	// Apply both search and state, drop to <=8 rows (hiding controls), then rise back to >8:
	// stale search and state do not silently re-apply.
	act(() =>
		tree.root.findByProps({ "data-queue-state": "paused" }).props.onClick(),
	);
	act(() =>
		tree.root
			.findByProps({ "data-queue-search": true })
			.findByType("input")
			.props.onChange({ target: { value: "concert" } }),
	);
	expect(shown(tree)).toEqual(["Concert.2030.FLAC"]);

	act(() => tree.update(viewFor(7, ["Downloading", "Paused", "Queued"])));
	expect(tree.root.findAllByProps({ "data-queue-search": true })).toEqual([]);
	expect(shown(tree)).toHaveLength(7);

	act(() => tree.update(viewFor(9, ["Downloading", "Paused", "Queued"])));
	expect(
		tree.root.findByProps({ "data-queue-search": true }).findByType("input")
			.props.value,
	).toBe("");
	expect(
		tree.root.findByProps({ "data-queue-state": "all" }).props["aria-pressed"],
	).toBe(true);
	expect(shown(tree)).toHaveLength(9);
});
