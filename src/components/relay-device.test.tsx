import { Icon, type Reading } from "@kryptobaseddev/relay-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { DeviceCard } from "./relay-cards";
import { deviceWidgetId, missingDevice, relayDevice } from "./relay-device";
import {
	deviceWidgets,
	foldDevices,
	missingDeviceWidgets,
	relaySize,
} from "./relay-widgets";

const now = Date.parse("2026-01-10T12:03:00.000Z");
afterEach(() => vi.useRealTimers());

const item = (id: string, detail?: string): ReadingItem => ({
	id: `home-assistant:entity:${id}`,
	name: `Name of ${id}`,
	kind: id.startsWith("scene.") ? "scene" : "service",
	status: "Kind",
	...(detail !== undefined && { detail }),
	labels: { domain: id.slice(0, id.indexOf(".")), area: "living" },
});

it("maps the kinds a reading supports, with the state as it was read", () => {
	const read = (id: string, detail?: string) => {
		const device = relayDevice(item(id, detail));
		return device && [device.card, device.state, device.active, device.values];
	};
	const lit = { on: true, brightness: 80 };
	expect(read("light.a", "80%")).toEqual(["light", "80%", true, lit]);
	expect(read("light.a", "On")).toEqual(["light", "On", true, { on: true }]);
	expect(read("light.a", "Off")).toEqual([
		"light",
		"Off",
		false,
		{ on: false },
	]);
	expect(read("switch.a", "On")).toEqual(["toggle", "On", true, { on: true }]);
	expect(read("fan.a", "Off")).toEqual(["fan", "Off", false, { on: false }]);
	expect(read("fan.a", "On")).toEqual(["fan", "On", true, { on: true }]);
	expect(read("lock.a", "Locked")).toEqual([
		"lock",
		"Locked",
		false,
		{ locked: true },
	]);
	expect(read("lock.a")).toEqual(["lock", "Unknown", false, {}]);
	// Relay's own card would say less than these readings, or something else.
	for (const [id, state, card] of [
		["light.a", "0%", "light"],
		["lock.a", "Jammed", "lock"],
		["lock.a", "Not reachable", "lock"],
		["cover.a", "Open", "slider"],
		["cover.a", "Closed", "slider"],
		["climate.a", "21.5°", "thermostat"],
		["climate.a", "Heat cool", "thermostat"],
	] as const)
		expect(read(id, state)).toEqual([
			card,
			state,
			!["Closed", "Not reachable"].includes(state),
			undefined,
		]);
});

it("shows a missing or unreadable value as unknown and never fills it in", () => {
	for (const [id, detail] of [
		["light.a", undefined],
		["light.a", "Unknown"],
		["light.a", "300%"],
		["light.a", "bright"],
		["lock.a", "80%"],
		["lock.a", "Closed"],
		["climate.a", "warm"],
	] as const)
		expect(relayDevice(item(id, detail))).toMatchObject({
			state: "Unknown",
			active: false,
		});
	expect(relayDevice(item("light.a", "300%"))?.values).toEqual({});
	expect(relayDevice(item("lock.a", "Not reachable"))?.state).toBe(
		"Not reachable",
	);
});

it("gives a thermostat its own values, and makes up no scale, range or unit", () => {
	const read = (labels: Record<string, string>, detail = "21.5°") => {
		const reading = item("climate.a", detail);
		const device = relayDevice({
			...reading,
			labels: { ...reading.labels, ...labels },
		});
		if (!device) throw new Error("no thermostat");
		const html = (size: "Small" | "Compact" | "Large") =>
			renderToStaticMarkup(
				<DeviceCard
					device={device}
					kind="Climate"
					reading={{ status: "current", at: "3 min ago" }}
					source="Home hub"
					size={size}
					onDetails={() => undefined}
				/>,
			);
		return {
			device,
			small: html("Small"),
			compact: html("Compact"),
			large: html("Large"),
		};
	};
	const full = { mode: "Heat", measured: "21.5°", wanted: "20°" };
	const heat = read({ ...full, range: "7° to 35°", without: "fan" });
	expect(heat.device).toMatchObject({
		values: { mode: "Heat", target: 20, current: 21.5 },
		scale: { min: 7, max: 35 },
		without: ["fan"],
		active: true,
	});
	expect(heat.small).toContain("Measured 21.5°");
	expect(heat.compact).toMatch(/<strong>20°<\/strong>\s*<small>Heat</);
	expect(heat.compact).toContain("<small>Measured 21.5°</small>");
	expect(heat.large).toContain("Indoor 21.5°");
	expect(heat.large).not.toMatch(/°[CF]|Unknown|<small>Fan/);
	// The wanted temperature has no scale to stand on.
	expect(read(full).device.values).toBeUndefined();
	expect(read({}).device.values).toBeUndefined();
	// Two wanted temperatures are what the card is about, at every size.
	const range = read({
		mode: "Heat cool",
		measured: "22°",
		wanted: "20° to 24°",
	});
	for (const html of [range.small, range.compact, range.large]) {
		expect(html).toMatch(/<strong>20° to 24°<\/strong>\s*<small>Heat cool/);
		expect(html).toContain("Measured 22°");
		expect(html.match(/Heat cool/g)).toHaveLength(1);
		expect(html).not.toContain("Target Unknown");
	}
	expect(read({ mode: "Off", measured: "21.5°" }).device.active).toBe(false);
	// Off is off, also when no scale is known to draw the wanted temperature on.
	const same = read({ mode: "Heat cool", wanted: "20° to 20°" });
	expect(same.small).toContain("<strong>20° to 20°</strong>");
	expect(same.small).not.toContain("Unknown");
	const off = read({ mode: "Off", measured: "22°", wanted: "20°" }, "22°");
	expect(off.device.active).toBe(false);
	for (const html of [off.small, off.large]) {
		expect(html).toMatch(/<strong>22°<\/strong>\s*<small>Off/);
		expect(html).toContain("Wanted 20°");
	}
	expect(read({ mode: "Heat" }, "Not reachable").device.values).toBeUndefined();
});

it("shows a closed padlock only for a lock that is locked", () => {
	const icon = (detail?: string) => {
		const device = relayDevice(item("lock.a", detail));
		if (!device) throw new Error("no lock");
		const html = renderToStaticMarkup(
			<DeviceCard
				device={device}
				kind="Lock"
				reading={{ status: "current", at: "3 min ago" }}
				source="Home hub"
				size="Small"
				onDetails={() => undefined}
			/>,
		);
		return /class="token"><svg[^>]*><path d="([^"]*)"/.exec(html)?.[1];
	};
	const picture = (name: string) =>
		/ d="([^"]*)"/.exec(renderToStaticMarkup(<Icon name={name} />))?.[1];
	expect(icon("Locked")).toBe(picture("lock"));
	for (const open of ["Unlocked", "Unlocking", "Open", "Opening"])
		expect(icon(open)).toBe(picture("unlock"));
	expect(icon("Jammed")).toBe(picture("alert"));
	for (const unsure of ["Locking", "Not reachable", "Unknown", undefined])
		expect(icon(unsure)).toBe(picture("more"));
});

it("says why a pinned device is not known before it names the home", () => {
	const device = missingDevice("p", "smart-device:p:lock.front");
	if (!device) throw new Error("no lock");
	for (const size of ["Small", "Compact", "Medium", "Large"] as const)
		expect(
			renderToStaticMarkup(
				<DeviceCard
					device={device}
					kind="Device"
					reading={{ status: "unknown", note: "Last check failed" }}
					home="Cabin"
					source="Cabin"
					size={size}
					onDetails={() => undefined}
				/>,
			),
		).toContain("Unconfirmed · Last check failed");
});

it("leaves out the colour of a lamp that is known to be white", () => {
	const reading = item("light.a", "80%");
	const white = relayDevice({
		...reading,
		labels: { ...reading.labels, light: "White" },
	});
	expect(white?.without).toEqual(["color"]);
	expect(relayDevice(reading)?.without).toEqual([]);
});

it("leaves out what a device does not have, and only that", () => {
	const rows = (id: string, detail: string, without?: string) => {
		const reading = item(id, detail);
		const device = relayDevice({
			...reading,
			labels: { ...reading.labels, ...(without && { without }) },
		});
		if (!device) throw new Error("no card");
		return (
			renderToStaticMarkup(
				<DeviceCard
					device={device}
					kind="Kind"
					reading={{ status: "current", at: "3 min ago" }}
					source="Home hub"
					size="Large"
					onDetails={() => undefined}
				/>,
			).match(/Unknown/g) ?? []
		).length;
	};
	expect(rows("light.a", "On", "dimmer, color")).toBe(0);
	expect(rows("light.a", "80%", "color")).toBe(0);
	expect(rows("light.a", "On")).toBeGreaterThan(0);
	expect(rows("fan.a", "On", "speed, direction")).toBe(0);
	expect(rows("fan.a", "On")).toBeGreaterThan(0);
	// Home Assistant's lock never reports a battery.
	expect(rows("lock.a", "Locked")).toBe(0);
});

it("takes a lamp's colour and a fan's speed only as they were read", () => {
	const values = (
		id: string,
		detail: string,
		labels: Record<string, string>,
	) => {
		const reading = item(id, detail);
		return relayDevice({ ...reading, labels: { ...reading.labels, ...labels } })
			?.values;
	};
	expect(values("light.a", "80%", { color: "#0009ff" })).toEqual({
		on: true,
		brightness: 80,
		color: "#0009ff",
	});
	expect(values("light.a", "On", { color: "url(x)" })).toEqual({ on: true });
	expect(values("fan.a", "On", { speed: "67%" })).toEqual({
		on: true,
		speed: "67%",
	});
	expect(values("fan.a", "On", { speed: "fast" })).toEqual({ on: true });
	expect(values("fan.a", "Off", { speed: "67%" })).toEqual({ on: false });
	expect(values("fan.a", "On", { direction: "Reverse" })).toEqual({
		on: true,
		direction: "Reverse",
	});
	expect(values("fan.a", "On", { direction: "Up" })).toEqual({ on: true });
});

it("leaves every other reading to its row", () => {
	for (const id of ["scene.a", "media_player.a", "vacuum.a", "constructor.a"])
		expect(relayDevice(item(id, "On"))).toBeUndefined();
	expect(
		relayDevice({ id: "home-assistant:light", name: "Lights", detail: "On" }),
	).toBeUndefined();
	expect(
		deviceWidgetId("p", `home-assistant:entity:light.${"a".repeat(160)}`),
	).toBeUndefined();
	expect(missingDevice("p", "smart-provider:p")).toBeUndefined();
	expect(missingDevice("p", "smart-device:p2:light.a")).toBeUndefined();
	expect(missingDevice("p", "smart-device:p:light.a")).toMatchObject({
		name: "light.a",
		state: "Unknown",
	});
});

const provider = (over: Partial<Provider> = {}): Provider => ({
	id: "p",
	driver: "home-assistant",
	name: "Home hub",
	baseUrl: "http://192.0.2.20:8123",
	updatedAt: "2026-01-10T12:00:00.000Z",
	homeStates: true,
	reading: {
		ok: true,
		checkedAt: "2026-01-10T12:00:00.000Z",
		detail: "Read",
		items: [
			{
				id: "home-assistant:room:living",
				name: "Living room",
				kind: "room",
				status: "2 entities",
				labels: { area: "living" },
			},
			item("light.a", "80%"),
			item("vacuum.a", "Docked"),
		],
	},
	...over,
});
const shown = (checked: Provider) => {
	const { widgets, rows } = deviceWidgets(
		checked,
		checked.reading?.items ?? [],
		"smart",
		() => undefined,
	);
	return {
		ids: widgets.map(({ id }) => id),
		rows: rows.map(({ id }) => id),
		card: widgets[0]?.content as { props: { reading: Reading } },
	};
};

it("gives each device a widget of its own and says how old its reading is", () => {
	vi.useFakeTimers({ now });
	const { ids, rows, card } = shown(provider());
	expect(ids).toEqual(["smart-device:p:light.a"]);
	expect(rows).toEqual([
		"home-assistant:room:living",
		"home-assistant:entity:vacuum.a",
	]);
	expect(card.props.reading).toEqual({
		status: "current",
		at: "3 min ago",
		note: "Living room",
	});
	vi.setSystemTime(now + 3 * 86_400_000);
	expect(shown(provider()).card.props.reading).toMatchObject({
		status: "stale",
		at: "3 days ago",
	});
	vi.setSystemTime(now - 86_400_000);
	expect(shown(provider()).card.props.reading).toEqual({
		status: "unknown",
		note: "Check time is unclear",
	});
	expect(shown(provider({ homeStates: false })).ids).toEqual([]);
});

it("keeps a pinned device on Overview as unknown when the reading lacks it", () => {
	const missing = (over: Partial<Provider>) =>
		missingDeviceWidgets(
			provider(over),
			["overview", "smart-device:p:lock.front", "smart-device:other:lock.a"],
			[],
			() => undefined,
		).map(({ id, content }) => [
			id,
			(content as { props: { reading: Reading } }).props.reading.note,
		]);
	const id = "smart-device:p:lock.front";
	expect(missing({})).toEqual([[id, "Not in the last check"]]);
	expect(missing({ reading: undefined })).toEqual([[id, "Not checked"]]);
	expect(missing({ homeStates: false })).toEqual([
		[id, "States are not saved"],
	]);
	expect(
		missing({
			reading: { ok: false, checkedAt: "", detail: "", items: [] },
		}),
	).toEqual([[id, "Last check failed"]]);
});

it("draws a device card with its facts and no control but Details", () => {
	for (const [id, state] of [
		["light.a", "80%"],
		["light.a", undefined],
		["switch.a", "On"],
		["fan.a", "On"],
		["fan.a", "Off"],
		["lock.a", "Locked"],
		["lock.a", "Jammed"],
		["cover.a", "Open"],
		["climate.a", "21.5°"],
	] as const)
		for (const size of ["Small", "Compact", "Medium", "Large"] as const) {
			const device = relayDevice(item(id, state));
			if (!device) throw new Error(`no card for ${id}`);
			const html = renderToStaticMarkup(
				<DeviceCard
					device={device}
					kind="Kind"
					reading={{ status: "current", at: "3 min ago", note: "Living room" }}
					room="Living room"
					source="Home hub"
					size={size}
					onDetails={() => undefined}
				/>,
			);
			expect(html).toContain(state ?? "Unknown");
			expect(html).toContain("Checked 3 min ago · Living room");
			expect(html).toContain("read only");
			expect(
				html.match(/<(button|input|select|a)\b|role="(switch|slider)"/g),
			).toEqual(["<button"]);
			expect(html).toContain(`aria-label="Details, Name of ${id}"`);
			// Nothing but the reading: no sample value of Relay's own cards.
			expect(html).not.toMatch(/#ffbd60|Relay 03|Dry contact|89%|72|Garden/i);
		}
});

it("folds the devices after the first ones, in the person's order, and leaves hidden ones out", () => {
	const many = Array.from({ length: 30 }, (_, index) => ({
		id: `d${index}`,
		title: "",
		content: null,
		hiddenWith: "smart-provider:p",
	}));
	const other = { id: "other", title: "", content: null };
	const order = [
		"d29",
		"d0",
		"other",
		...many.slice(1, 29).map(({ id }) => id),
	];
	const { widgets, shown, total } = foldDevices([...many, other], order, [
		"d1",
	]);
	expect([shown, total]).toEqual([24, 29]);
	const drawn = widgets.filter(({ folded }) => !folded).map(({ id }) => id);
	expect(drawn).toContain("d29");
	expect(drawn).toContain("other");
	expect(drawn).toContain("d23");
	expect(drawn).not.toContain("d24");
});

it("follows the height somebody chose, or else the width", () => {
	expect([1, 2, 3, 4].map((width) => relaySize(width as 1))).toEqual([
		"Small",
		"Compact",
		"Medium",
		"Large",
	]);
	expect([1, 2, 3].map((height) => relaySize(4, height as 1))).toEqual([
		"Small",
		"Compact",
		"Large",
	]);
});
