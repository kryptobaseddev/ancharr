import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
	inventoryRows,
	inventorySearch,
	type SearchQuery,
	searchRows,
} from "#/lib/inventory-search";
import type { HubHost, HubService } from "./hub-data";
import { InventoryTable } from "./inventory-table";

const useVirtualizerMock = vi.hoisted(() => vi.fn());
const lifecycleWarning = vi.hoisted(
	() => "flushSync was called from inside a lifecycle method",
);

vi.mock("@tanstack/react-virtual", () => ({
	useVirtualizer: (options: { count: number; useFlushSync?: boolean }) => {
		useVirtualizerMock(options);
		if (options.useFlushSync !== false) console.error(lifecycleWarning);
		return {
			getTotalSize: () => options.count * 64,
			getVirtualItems: () =>
				Array.from({ length: options.count }, (_, index) => ({
					index,
					start: index * 64,
				})),
		};
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const host: HubHost = {
	id: "nas",
	name: "Media NAS",
	role: "Computer",
	ip: "192.0.2.42",
};
const props = {
	hosts: [host],
	services: [],
	selectDevice: () => undefined,
	selectService: () => undefined,
};
let trees: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of trees) act(() => tree.unmount());
	trees = [];
	useVirtualizerMock.mockClear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function mount(extra: Partial<Parameters<typeof InventoryTable>[0]> = {}) {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(<InventoryTable {...props} {...extra} />);
	});
	if (!tree) throw new Error("InventoryTable did not mount");
	trees.push(tree);
	return tree;
}

it("disables synchronous flushing without the React 19 lifecycle warning", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	mount();
	expect(useVirtualizerMock).toHaveBeenCalledWith(
		expect.objectContaining({ useFlushSync: false }),
	);
	expect(
		error.mock.calls.some((call) => String(call[0]).includes(lifecycleWarning)),
	).toBe(false);
});

it("renders accessible kind and undo controls that invoke their actions", () => {
	const onRoleChange = vi.fn();
	const onUndoRole = vi.fn();
	const tree = mount({
		onRoleChange,
		onUndoRole,
		undoRoleIds: new Set(["nas"]),
	});
	const select = tree.root.findByProps({ "aria-label": "Kind for Media NAS" });
	expect(select.props.value).toBe("Computer");
	act(() => select.props.onChange({ target: { value: "NAS" } }));
	expect(onRoleChange).toHaveBeenCalledWith(host, "NAS");
	const undo = tree.root.findByProps({ children: "Undo kind" });
	act(() => undo.props.onClick());
	expect(onUndoRole).toHaveBeenCalledWith(host);
});

it("renders read-only kind text without editing callbacks", () => {
	const tree = mount();
	expect(
		tree.root.findAllByProps({ "aria-label": "Kind for Media NAS" }),
	).toEqual([]);
	expect(JSON.stringify(tree.toJSON())).toContain("Computer");
	expect(JSON.stringify(tree.toJSON())).not.toContain("Undo kind");
});

const fleet: HubHost[] = [
	host,
	{ id: "pc", name: "Owner laptop", role: "Computer", ip: "192.0.2.50" },
	{ id: "tv", name: "Den TV", role: "TV", ip: "192.0.2.60", status: "planned" },
	{ id: "router", name: "Edge", role: "Router", ip: "192.0.2.1" },
];
const apps: HubService[] = [
	{
		id: "plex",
		name: "Plex",
		category: "Media",
		ip: "192.0.2.42",
		port: 32400,
		url: "http://192.0.2.42:32400",
		container: "plex",
	},
	{
		id: "files",
		name: "Files",
		category: "Storage",
		ip: "192.0.2.42",
		port: 5000,
		url: "http://192.0.2.42:5000",
	},
];

/** The browser's answer to the one media query the table asks: phones and tablets, or desktop. */
function viewport(width: number) {
	vi.stubGlobal("window", {
		matchMedia: (query: string) => ({
			matches: width <= Number(/max-width: ([\d.]+)px/.exec(query)?.[1]),
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
}
const shownIds = (tree: ReactTestRenderer) =>
	tree.root
		.findAll((node) => typeof node.type === "string")
		.flatMap((node) => node.props["data-inventory-row"] ?? []);
const expected = (query: SearchQuery, hosts = fleet, services = apps) =>
	searchRows(inventorySearch, inventoryRows(hosts, services), query).rows.map(
		({ id }) => id,
	);
const press = (tree: ReactTestRenderer, props: Record<string, unknown>) =>
	act(() => tree.root.findByProps(props).props.onClick());
const text = (tree: ReactTestRenderer) => JSON.stringify(tree.toJSON());

it.each([
	["phone", 390],
	["tablet", 820],
])("reflows to labelled cards with every field and action on a %s", (_, width) => {
	viewport(width);
	const selectDevice = vi.fn();
	const selectService = vi.fn();
	const onRoleChange = vi.fn();
	const onUndoRole = vi.fn();
	const tree = mount({
		hosts: fleet,
		services: apps,
		selectDevice,
		selectService,
		onRoleChange,
		onUndoRole,
		undoRoleIds: new Set(["nas"]),
	});
	// No table is left to scroll sideways: every row is a list item with its fields named.
	expect(tree.root.findAllByType("table")).toEqual([]);
	expect(useVirtualizerMock).toHaveBeenLastCalledWith(
		expect.objectContaining({ count: 0 }),
	);
	const cards = tree.root.findByProps({ "data-inventory-cards": true });
	expect(cards.type).toBe("ul");
	expect(shownIds(tree)).toEqual(expected({}));
	const tv = tree.root.findByProps({ "data-inventory-row": "host:tv" });
	expect(tv.type).toBe("li");
	expect(tv.findAllByType("dt").map((label) => label.props.children)).toEqual([
		"Type",
		"Address",
		"Details",
		"Status",
	]);
	const values = (card: typeof tv) =>
		card
			.findAllByType("dd")
			.map((value) =>
				value.children.filter((child) => typeof child === "string").join(""),
			);
	expect(values(tv)).toEqual([
		"Device · Peripheral",
		"192.0.2.60",
		"",
		"planned",
	]);
	// The name drills down, and the kind and undo controls work as in the table.
	act(() => tv.findAllByType("button")[0].props.onClick());
	expect(selectDevice).toHaveBeenCalledWith(fleet[2]);
	const plex = tree.root.findByProps({ "data-inventory-row": "service:plex" });
	act(() => plex.findAllByType("button")[0].props.onClick());
	expect(selectService).toHaveBeenCalledWith(apps[0]);
	expect(values(plex)).toEqual([
		"Service · Media",
		"192.0.2.42:32400",
		"Media",
		"Container",
	]);
	const kind = tree.root.findByProps({ "aria-label": "Kind for Den TV" });
	expect(kind.props.className).toContain("h-11");
	act(() => kind.props.onChange({ target: { value: "NAS" } }));
	expect(onRoleChange).toHaveBeenCalledWith(fleet[2], "NAS");
	act(() => tree.root.findByProps({ children: "Undo kind" }).props.onClick());
	expect(onUndoRole).toHaveBeenCalledWith(host);
});

it("filters saved inventory by the same category and role fields used by agents", () => {
	viewport(390);
	const tree = mount({ hosts: fleet, services: apps });
	const category = tree.root.findByProps({
		"aria-label": "Filter by category",
	});
	act(() =>
		category.props.onChange({ target: { value: "Network appliance" } }),
	);
	expect(shownIds(tree)).toEqual(["host:router"]);
	const role = tree.root.findByProps({ "aria-label": "Filter by device role" });
	act(() => role.props.onChange({ target: { value: "Router" } }));
	expect(shownIds(tree)).toEqual(["host:router"]);
	const query: SearchQuery = {
		filters: [
			{ field: "category", op: "eq", value: "Network appliance" },
			{ field: "role", op: "eq", value: "Router" },
		],
	};
	expect(shownIds(tree)).toEqual(expected(query));
});

it("clears a category and role that an inline kind edit leaves without records", () => {
	const router: HubHost = {
		id: "router",
		name: "Edge",
		role: "Router",
		ip: "192.0.2.1",
	};
	const tree = mount({ hosts: [host, router] });
	const choose = (label: string, value: string) =>
		act(() =>
			tree.root
				.findByProps({ "aria-label": label })
				.props.onChange({ target: { value } }),
		);
	const selected = (label: string) =>
		tree.root.findByProps({ "aria-label": label }).props.value;
	choose("Filter by category", "Network host");
	choose("Filter by device role", "Computer");
	expect(selected("Filter by category")).toBe("Network host");
	act(() =>
		tree.update(
			<InventoryTable {...props} hosts={[{ ...host, role: "NAS" }, router]} />,
		),
	);
	expect(selected("Filter by category")).toBe("");
	expect(selected("Filter by device role")).toBe("");
	expect(text(tree)).toContain("Media NAS");
});

it("keeps the dense table on desktop and lets it shrink with its card", () => {
	viewport(1280);
	const tree = mount({ hosts: fleet, services: apps });
	const table = tree.root.findByType("table");
	expect(table.props.className).not.toMatch(/min-w-\[/);
	expect(tree.root.findAllByProps({ "data-inventory-cards": true })).toEqual(
		[],
	);
	expect(
		tree.root.findAllByType("th").map((header) => header.props.style),
	).toEqual(
		[220, 150, 190, 260, 130].map((share) => ({ flex: `${share} 1 0` })),
	);
	for (const cell of tree.root.findAllByType("td"))
		expect(cell.props.className).toContain("min-w-0");
	expect(shownIds(tree)).toEqual(expected({}));
});

it.each([
	["cards", 390],
	["the table", 1280],
])("lists devices and services by name, then id, until a sort is chosen, on %s", (_, width) => {
	viewport(width);
	// Whatever order the page is handed, it shows the shared default order.
	const tree = mount({ hosts: [...fleet].reverse(), services: apps });
	expect(shownIds(tree)).toEqual([
		"host:tv",
		"host:router",
		"service:files",
		"host:nas",
		"host:pc",
		"service:plex",
	]);
	expect(shownIds(tree)).toEqual(expected({}));
	expect(shownIds(tree)).toEqual(expected({ sort: { field: "name" } }));
	if (width >= 1024)
		// The Name header says so, and the others say they do not sort.
		expect(
			tree.root.findAllByType("th").map((header) => header.props["aria-sort"]),
		).toEqual(["ascending", "none", "none", "none", "none"]);
	else
		expect(
			tree.root
				.findByProps({ "aria-label": "Sort inventory by" })
				.findAllByType("option")[0].props.children,
		).toBe("Default order");
});

it.each([
	["cards", 390],
	["the table", 1280],
])("shows what the shared search contract returns, in its order, on %s", (_, width) => {
	vi.useFakeTimers();
	viewport(width);
	const tree = mount({ hosts: fleet, services: apps });
	const fields = ["name", "type", "address", "detail", "status"];
	const sortBy = (field: string) =>
		width < 1024
			? act(() =>
					tree.root
						.findByProps({ "aria-label": "Sort inventory by" })
						.props.onChange({ target: { value: field } }),
				)
			: act(() =>
					tree.root
						.findAllByType("th")
						[fields.indexOf(field)].findByType("button")
						.props.onClick({}),
				);
	const reverse = () =>
		width < 1024
			? press(tree, { "data-inventory-reverse": true })
			: sortBy("address");

	press(tree, { "data-inventory-type": "Service" });
	const services = { field: "type", op: "eq", value: "Service" } as const;
	expect(shownIds(tree)).toEqual(expected({ filters: [services] }));
	expect(shownIds(tree)).toEqual(["service:files", "service:plex"]);

	press(tree, { "data-inventory-type": "all" });
	sortBy("address");
	expect(shownIds(tree)).toEqual(expected({ sort: { field: "address" } }));
	reverse();
	expect(shownIds(tree)).toEqual(
		expected({ sort: { field: "address", direction: "desc" } }),
	);

	const input = tree.root.findByProps({ id: "inventory-filter" });
	act(() => input.props.onChange({ target: { value: "media 192.0.2.42" } }));
	act(() => {
		vi.advanceTimersByTime(250);
	});
	const query: SearchQuery = {
		search: "media 192.0.2.42",
		sort: { field: "address", direction: "desc" },
	};
	expect(shownIds(tree)).toEqual(expected(query));
	expect(shownIds(tree)).toEqual(["service:plex", "host:nas"]);
	expect(text(tree)).toContain('"2"," ","items"');
});

it("pages cards 25 at a time and says how many are left", () => {
	viewport(390);
	const many = Array.from({ length: 60 }, (_, index) => ({
		...host,
		id: `h${index}`,
		name: `Device ${index}`,
	}));
	const tree = mount({ hosts: many, services: [] });
	const more = () =>
		tree.root
			.findAllByType("button")
			.find((button) => String(button.props.children).startsWith("Show"));
	expect(shownIds(tree)).toHaveLength(25);
	expect(more()?.props.children.join("")).toBe("Show 25 more of 60");
	act(() => more()?.props.onClick());
	expect(shownIds(tree)).toHaveLength(50);
	expect(more()?.props.children.join("")).toBe("Show 10 more of 60");
	act(() => more()?.props.onClick());
	expect(shownIds(tree)).toEqual(expected({}, many, []));
	expect(more()).toBeUndefined();
});

it.each([
	["cards", 390],
	["the table", 1280],
])("tells an empty inventory from a search with no match on %s", (_, width) => {
	viewport(width);
	const none = mount({ hosts: [], services: [] });
	expect(text(none)).toContain("No devices or services are recorded yet.");
	expect(text(none)).not.toContain("No inventory matches this filter.");
	expect(none.root.findAllByType("table")).toEqual([]);

	const tree = mount({ hosts: [host], services: [] });
	press(tree, { "data-inventory-type": "Service" });
	expect(text(tree)).toContain("No inventory matches this filter.");
	expect(text(tree)).not.toContain("No devices or services are recorded yet.");
	expect(shownIds(tree)).toEqual([]);
	press(tree, { children: "Clear search and filters" });
	expect(shownIds(tree)).toEqual(["host:nas"]);
});

it.each([
	["cards", 390],
	["the table", 1280],
])("displays alias IPs when searching by alias and keeps compact/desktop sort fields identical on %s", (_, width) => {
	vi.useFakeTimers();
	viewport(width);
	const aliased: HubHost[] = [
		{ ...host, aliasIps: ["100.64.0.42", "192.0.2.43"] },
		fleet[1],
	];
	const tree = mount({ hosts: aliased, services: apps });
	if (width < 1024) {
		const options = tree.root
			.findByProps({ "aria-label": "Sort inventory by" })
			.findAllByType("option")
			.map((option) => option.props.value);
		// Exact 1:1 parity with desktop columns; no invisible aliasIps sort choice.
		expect(options).toEqual([
			"",
			"name",
			"type",
			"address",
			"detail",
			"status",
		]);
	}
	const input = tree.root.findByProps({ id: "inventory-filter" });
	act(() => input.props.onChange({ target: { value: "100.64.0.42" } }));
	act(() => {
		vi.advanceTimersByTime(250);
	});
	expect(shownIds(tree)).toEqual(["host:nas"]);
	expect(text(tree)).toContain("100.64.0.42, 192.0.2.43");
});
