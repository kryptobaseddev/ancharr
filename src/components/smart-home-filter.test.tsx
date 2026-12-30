import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { SmartHome } from "./smart-home";

let tree: ReactTestRenderer | undefined;
afterEach(() => {
	if (tree) act(() => tree?.unmount());
	vi.unstubAllGlobals();
});

const home = (id: string, name: string, lamps: string[]): Provider => ({
	id,
	driver: "home-assistant",
	name,
	baseUrl: "http://192.0.2.20:8123",
	updatedAt: "2026-01-10T11:00:00.000Z",
	homeStates: true,
	reading: {
		ok: true,
		checkedAt: "2026-01-10T12:00:00.000Z",
		detail: "",
		items: lamps.map((lamp) => ({
			id: `home-assistant:entity:light.${lamp}`,
			name: lamp,
			kind: "service",
			status: "Light",
			detail: "Off",
			labels: { domain: "light" },
		})),
	},
});

async function open(order: string[], providers: Provider[]) {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const values = new Map<string, string>();
	const scope = "ancharr:widget-layout:v1:user";
	values.set(
		scope,
		JSON.stringify({
			version: 1,
			screens: {
				smart: {
					order,
					sizes: {},
					hidden: [],
				},
			},
			pinned: [],
		}),
	);
	vi.stubGlobal("window", {
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
		localStorage: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
		},
		matchMedia: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
	await import("./relay-cards");
	const page = (shown: Provider[]) => (
		<SmartHome
			providers={shown}
			sample={false}
			inspect={() => undefined}
			userId="user"
		/>
	);
	await act(async () => {
		tree = create(page(providers));
	});
	const root = tree?.root;
	if (!root) throw new Error("Smart Home did not mount");
	const shown = () =>
		root
			.findAll(
				(node) => node.type === "section" && node.props["data-widget-id"],
			)
			.map((node) => node.props["data-widget-id"]);
	const search = (value: string) =>
		act(() =>
			root
				.find((node) => node.type === "input" && node.props.type === "search")
				.props.onChange({ target: { value } }),
		);
	const press = (label: string) =>
		act(() =>
			root
				.find(
					(node) =>
						node.type === "button" && node.props["aria-label"] === label,
				)
				.props.onClick(),
		);
	const read = (next: Provider[]) => act(() => tree?.update(page(next)));
	return { shown, search, press, read };
}

const device = (id: string, lamp: string) => `smart-device:${id}:light.${lamp}`;
const house = home("a", "House", ["hall_one", "hall_two", "attic"]);
const cabin = home("b", "Cabin", ["shed"]);

it("keeps the place of what the filter hides when a card is moved", async () => {
	const { shown, search, press } = await open(
		["smart-provider:b", device("b", "shed")],
		[house, cabin],
	);
	expect(shown()).toEqual([
		"smart-provider:b",
		device("b", "shed"),
		"smart-filter",
		device("a", "hall_one"),
		device("a", "hall_two"),
		device("a", "attic"),
		"smart-provider:a",
	]);
	search("hall");
	expect(shown()).toEqual([
		"smart-filter",
		device("a", "hall_one"),
		device("a", "hall_two"),
		"smart-provider:a",
	]);
	press("Edit layout");
	press("Move hall_two · House earlier");
	press("Done editing");
	search("");
	expect(shown()).toEqual([
		"smart-provider:b",
		device("b", "shed"),
		"smart-filter",
		device("a", "hall_two"),
		device("a", "hall_one"),
		device("a", "attic"),
		"smart-provider:a",
	]);
});

it("keeps the place of devices that a failed check leaves out", async () => {
	const { shown, press, read } = await open(
		[
			device("a", "attic"),
			"smart-filter",
			device("a", "hall_two"),
			device("a", "hall_one"),
			"smart-provider:a",
			"smart-provider:b",
			device("b", "shed"),
		],
		[house, cabin],
	);
	const failed: Provider = {
		...house,
		reading: {
			ok: false,
			checkedAt: "2026-01-10T12:05:00.000Z",
			detail: "No answer",
			items: [],
		},
	};
	read([failed, cabin]);
	expect(shown()).toEqual([
		"smart-filter",
		"smart-provider:a",
		"smart-provider:b",
		device("b", "shed"),
	]);
	press("Edit layout");
	press("Move shed · Cabin earlier");
	press("Done editing");
	read([house, cabin]);
	expect(shown()).toEqual([
		device("a", "attic"),
		"smart-filter",
		device("a", "hall_two"),
		device("a", "hall_one"),
		"smart-provider:a",
		device("b", "shed"),
		"smart-provider:b",
	]);
});

it("puts devices back at their connection when nothing was arranged before a failed check", async () => {
	const { shown, press, read } = await open([], [house, cabin]);
	const before = shown();
	read([{ ...house, reading: undefined }, cabin]);
	press("Edit layout");
	press("Move shed · Cabin later");
	press("Done editing");
	read([house, cabin]);
	expect(shown()).toEqual([
		...before.slice(0, -2),
		"smart-provider:b",
		device("b", "shed"),
	]);
});

it("names the home of a device only when there is more than one", async () => {
	const named = async (homes: Provider[]) => {
		await open([], homes);
		return tree?.root
			.findAll(
				(node) =>
					node.type === "section" &&
					String(node.props["data-widget-id"]).startsWith("smart-device:"),
			)
			.map((node) => node.props["aria-label"]);
	};
	expect(await named([home("a", "House", ["lamp"])])).toEqual(["lamp widget"]);
	act(() => tree?.unmount());
	expect(
		await named([home("a", "House", ["lamp"]), home("b", "Cabin", ["lamp"])]),
	).toEqual(["lamp · House widget", "lamp · Cabin widget"]);
	// The card says it too, and so does its button.
	const cards = JSON.stringify(tree?.toJSON());
	expect(cards).toContain("Details, lamp · Cabin");
});

it("shows every device while the layout is edited, so a moved card cannot vanish", async () => {
	const lamps = Array.from({ length: 30 }, (_, index) => `lamp_${index}`);
	const { shown, press } = await open([], [home("a", "House", lamps)]);
	expect(shown()).toHaveLength(26);
	press("Edit layout");
	expect(shown()).toHaveLength(32);
	press("Move lamp_23 later");
	expect(shown().slice(24, 26)).toEqual([
		device("a", "lamp_24"),
		device("a", "lamp_23"),
	]);
	expect(shown().at(-1)).toBe("smart-provider:a");
});
