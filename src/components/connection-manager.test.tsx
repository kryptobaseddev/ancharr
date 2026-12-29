import type { ReactElement } from "react";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { Connections } from "./connection-manager";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const checkedAt = new Date().toISOString();
const providers: Provider[] = [
	{
		id: "dns",
		name: "Hallway DNS",
		driver: "pihole",
		baseUrl: "http://192.0.2.1",
		updatedAt: checkedAt,
		reading: { ok: true, checkedAt, detail: "4 records.", items: [] },
		schedule: { intervalMinutes: 60, nextAt: checkedAt, failures: 0 },
	},
	{
		id: "tv",
		name: "Series",
		driver: "sonarr",
		baseUrl: "http://192.0.2.2:8989",
		updatedAt: checkedAt,
		reading: { ok: false, checkedAt, detail: "Refused.", items: [] },
	},
	{
		id: "proxy",
		name: "Proxy",
		driver: "npm",
		baseUrl: "http://192.0.2.3:81",
		updatedAt: checkedAt,
	},
];

const change = vi.fn(async () => true);
const confirm = vi.fn(() => true);
let tree: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("window", {
		location: { hash: "", origin: "https://hub.example.org" },
		confirm,
		scrollTo: vi.fn(),
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	});
});

afterEach(() => {
	act(() => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

function mount(
	saved = providers,
	createNodeMock: (element: ReactElement) => unknown = () => null,
	failed = false,
) {
	act(() => {
		tree = create(
			<Connections
				model={{
					sample: false,
					failed,
					busy: false,
					notice: "",
					isAdmin: true,
					canSave: true,
					signInOrigin: "https://hub.example.org",
					userId: undefined,
					providers: saved,
					load: async () => undefined,
					change,
				}}
			/>,
			{ createNodeMock },
		);
	});
	if (!tree) throw new Error("not mounted");
	return tree.root;
}

const text = (node: ReactTestInstance | string): string =>
	typeof node === "string" ? node : node.children.map(text).join("");
const card = (root: ReactTestInstance, name: string) =>
	root.find(
		({ type, props }) => type === "section" && props["aria-label"] === name,
	);
const button = (root: ReactTestInstance, label: string) =>
	root.find(
		({ type, props, children }) =>
			type === "button" &&
			(props["aria-label"] ?? children.map(text).join("")) === label,
	);
const catalogOf = (root: ReactTestInstance) =>
	root.find(
		(node) =>
			node.type === "details" &&
			text(node.findByType("summary")).includes("Adapter catalog"),
	);

it("starts each saved provider as a labeled summary with its status and actions in sight", () => {
	const root = mount();
	for (const [name, service, status, action] of [
		["Hallway DNS", "Pi-hole", "Working", "Refresh"],
		["Series", "Sonarr", "Last check failed", "Retry"],
		["Proxy", "NGINX Proxy Manager", "Not checked yet", "Check"],
	]) {
		const shown = card(root, name);
		const details = shown.findByType("details");
		expect(details.props.open).toBeFalsy();
		const summary = details.findByType("summary");
		expect(text(summary)).toBe(`${name}${service}`);

		// Whatever is not inside the closed details stays on screen.
		const folded = new Set(details.findAll(() => true));
		const badge = shown.find(({ props }) => props["data-state"]);
		expect(text(badge)).toBe(status);
		expect(folded.has(badge)).toBe(false);
		for (const label of [action, "Edit", "Remove"])
			expect(folded.has(button(shown, `${label} ${name}`))).toBe(false);
	}
});

it("folds the address, reading, advice and schedule behind a native, focusable control", () => {
	const root = mount();
	const details = card(root, "Series").findByType("details");
	// The browser opens details by click, tap, Enter and Space, unless something intervenes.
	const summary = details.children[0] as ReactTestInstance;
	expect(summary.type).toBe("summary");
	expect(summary.props.onClick).toBeUndefined();
	expect(summary.props.tabIndex).toBeUndefined();
	expect(text(details)).toContain("http://192.0.2.2:8989");
	expect(text(details)).toContain("Refused.");
	expect(text(details)).toContain("This connection has never worked.");
	expect(details.findAllByType("select")).toHaveLength(1);
	expect(button(details, "Check every hour: Series")).toBeDefined();
});

it("keeps every management action of a saved provider working", async () => {
	const root = mount();
	const shown = card(root, "Hallway DNS");
	await act(async () => button(shown, "Refresh Hallway DNS").props.onClick());
	expect(change).toHaveBeenLastCalledWith({ action: "poll", id: "dns" });

	await act(async () =>
		shown.findByType("select").props.onChange({ target: { value: "off" } }),
	);
	expect(change).toHaveBeenLastCalledWith({
		action: "schedule",
		id: "dns",
		intervalMinutes: null,
	});

	confirm.mockReturnValueOnce(false);
	await act(async () => button(shown, "Remove Hallway DNS").props.onClick());
	expect(change).toHaveBeenCalledTimes(2);
	await act(async () => button(shown, "Remove Hallway DNS").props.onClick());
	expect(change).toHaveBeenLastCalledWith({ action: "delete", id: "dns" });

	act(() => button(shown, "Edit Hallway DNS").props.onClick());
	expect(root.findByProps({ id: "connection-name" }).props.defaultValue).toBe(
		"Hallway DNS",
	);
});

it("puts Add connection and the closed catalog before every saved provider", () => {
	const summary = { focus: vi.fn() };
	const node = {
		open: false,
		scrollIntoView: vi.fn(),
		querySelector: () => summary,
	};
	const root = mount(providers, ({ type }) =>
		type === "details" ? node : null,
	);
	const all = root.findAll(({ type }) => typeof type === "string");
	const add = button(root, "Add connection");
	const catalog = catalogOf(root);
	expect(catalog.props.open).toBe(false);
	const first = all.indexOf(card(root, "Hallway DNS"));
	expect(all.indexOf(add)).toBeLessThan(all.indexOf(catalog));
	expect(all.indexOf(catalog)).toBeLessThan(first);

	act(() => add.props.onClick());
	expect(node.open).toBe(true);
	expect(node.scrollIntoView).toHaveBeenCalledOnce();
	expect(summary.focus).toHaveBeenCalledWith({ preventScroll: true });
});

it("opens the catalog by itself while nothing is connected", () => {
	expect(catalogOf(mount([])).props.open).toBe(true);
});

it("keeps the catalog closed when the saved connections could not be loaded", () => {
	const root = mount([], undefined, true);
	expect(root.findByProps({ id: "connections-failed" })).toBeDefined();
	expect(catalogOf(root).props.open).toBe(false);
});
