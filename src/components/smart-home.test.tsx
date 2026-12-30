import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
	SceneControlView,
	type SceneJob,
	sceneOutcome,
} from "#/components/scene-control";
import { demoScene, filterHomeItems, SmartHome } from "#/components/smart-home";
import type { Provider } from "#/lib/adapters/providers";

const provider: Provider = {
	id: "provider-home",
	driver: "home-assistant",
	name: "Home hub",
	baseUrl: "http://192.0.2.20:8123",
	updatedAt: "2026-01-10T11:00:00.000Z",
	homeStates: true,
	reading: {
		ok: true,
		checkedAt: "2026-01-10T12:00:00.000Z",
		detail: "Read 4 entity groups",
		items: [
			{
				id: "home-assistant:light",
				name: "Lights",
				kind: "service",
				status: "4 entities",
				detail: "2 active",
			},
			{
				id: "home-assistant:room:living",
				name: "Living room",
				kind: "room",
				status: "4 entities",
				detail: "3 active",
				labels: { area: "living" },
			},
			{
				id: "home-assistant:entity:light.lamps",
				name: "Lamps",
				kind: "service",
				status: "Light",
				detail: "80%",
				labels: { domain: "light", area: "living" },
			},
			{
				id: "home-assistant:scene",
				name: "Scenes",
				kind: "scene",
				status: "2 entities",
				detail: "1 active",
			},
			{
				id: "home-assistant:climate",
				name: "Climate",
				kind: "service",
				status: "1 entity",
				detail: "0 active",
			},
		],
	},
};

const callbacks = {
	inspect: () => undefined,
};

let phoneTree: ReactTestRenderer | undefined;
afterEach(() => {
	if (phoneTree) act(() => phoneTree?.unmount());
	phoneTree = undefined;
	vi.unstubAllGlobals();
});

// First in this file: a server render that leaves a card loading spoils the
// context values that the test renderer reads afterwards.
it("gives every sample widget a height control and keeps its actions", async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const values = new Map<string, string>();
	vi.stubGlobal("window", {
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
		localStorage: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
		},
		matchMedia: () => ({
			matches: true,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
	const onMedia = vi.fn();
	let tree: ReactTestRenderer | undefined;
	// Loaded first, as act() leaves a page that waits no time to read files.
	await import("./relay-cards");
	await act(async () => {
		tree = create(
			<SmartHome providers={[]} sample {...callbacks} onMedia={onMedia} />,
		);
	});
	if (!tree) throw new Error("Smart Home did not mount");
	phoneTree = tree;
	const root = tree.root;
	const press = (text: string) =>
		act(() =>
			root
				.find(
					(node) =>
						node.type === "button" &&
						(node.children.includes(text) || node.props["aria-label"] === text),
				)
				.props.onClick(),
		);

	press("Edit layout");
	for (const id of [
		"demo-scene",
		"demo-controls",
		"demo-media",
		"demo-lamps",
		"demo-shades",
		"demo-thermostat",
	]) {
		expect(
			root
				.find((node) => node.props["data-widget-id"] === id)
				.findAll((node) => node.props["data-height-option"] !== undefined)
				.map((node) => node.props["aria-pressed"]),
		).toEqual([false, false, false]);
	}
	act(() =>
		root
			.find(
				(node) =>
					node.props["aria-label"] ===
					"Compact height for Simulated room controls",
			)
			.props.onClick(),
	);
	expect(
		JSON.parse(values.get("ancharr:widget-layout:v1:sample") ?? "{}").screens
			.smart,
	).toEqual({
		order: [],
		sizes: {},
		hidden: [],
		heights: { "demo-controls": 1 },
	});

	press("Start movie night");
	expect(JSON.stringify(tree.toJSON())).toContain(
		"Simulated Movie night scene selected. No devices were contacted.",
	);
	// The scene moves the Relay cards, and a card moves the values beside it.
	const widget = (id: string) =>
		root.find((node) => node.props["data-widget-id"] === id);
	expect(
		widget("demo-lamps").find((node) => node.props.type === "range").props
			.value,
	).toBe(15);
	act(() =>
		widget("demo-lamps")
			.find((node) => node.props.role === "switch")
			.props.onClick(),
	);
	expect(
		widget("demo-controls")
			.findAll((node) => node.type === "dd")
			.map((node) => node.children.join("")),
	).toEqual(["Off", "Closed", "71°F"]);
	press("Restore previous scene");
	expect(
		widget("demo-controls")
			.findAll((node) => node.type === "dd")
			.map((node) => node.children.join("")),
	).toEqual(["80%", "Open", "71°F"]);
	act(() =>
		root
			.find(
				(node) =>
					node.type === "button" &&
					node.props.className === "hub-card hub-row w-full",
			)
			.props.onClick(),
	);
	expect(onMedia).toHaveBeenCalledOnce();
});

it("renders confirmed lights, rooms, scenes and timestamps with inspect selectors", () => {
	const html = renderToStaticMarkup(
		<SmartHome providers={[provider]} sample={false} {...callbacks} />,
	);

	expect(html).toContain(
		"Latest confirmed Home Assistant readings · Read only",
	);
	expect(html).toContain('dateTime="2026-01-10T12:00:00.000Z"');
	expect(html).toContain('aria-label="Inspect Lights reading"');
	// A room whose devices are all cards has no heading of its own.
	expect(html).not.toContain('aria-label="Living room"');
	expect(html).toContain("Living room");
	expect(html).toContain('aria-label="Inspect Lamps reading"');
	expect(html).toContain('aria-label="Inspect Scenes reading"');
	expect(html).toContain('aria-label="Inspect Climate reading"');
	expect(html).toContain("4 devices · 2 active");
	expect(html).not.toMatch(/entit(y|ies)/);
	expect(html).toContain("80%");
	expect(html).toContain(
		"People, device trackers and presence states are never saved",
	);
	expect(html).not.toContain("What devices are doing is not saved");
	expect(html).not.toContain("Start movie night");
});

it("counts a room's devices, and says how many are cards", () => {
	const reading = provider.reading;
	if (!reading) throw new Error("fixture reading missing");
	const html = renderToStaticMarkup(
		<SmartHome
			providers={[
				{
					...provider,
					reading: {
						...reading,
						items: [
							...reading.items,
							{
								id: "home-assistant:entity:vacuum.robot",
								name: "Robot",
								kind: "service",
								status: "Vacuum",
								detail: "Docked",
								labels: { domain: "vacuum", area: "living" },
							},
						],
					},
				},
			]}
			sample={false}
			{...callbacks}
		/>,
	);
	expect(html).toContain('aria-label="Living room"');
	expect(html).toContain("4 devices · 3 active · 1 shown as cards");
});

it("shows the first devices of a large home, and all of them on request", async () => {
	const many: Provider = {
		...provider,
		reading: {
			ok: true,
			checkedAt: "2026-01-10T12:00:00.000Z",
			detail: "",
			items: Array.from({ length: 200 }, (_, index) => ({
				id: `home-assistant:entity:light.l${index}`,
				name: `Lamp ${index}`,
				kind: "service",
				status: "Light",
				detail: "Off",
				labels: { domain: "light" },
			})),
		},
	};
	const html = renderToStaticMarkup(
		<SmartHome providers={[many]} sample={false} {...callbacks} />,
	);
	expect(html.match(/data-widget-id="smart-device:/g)).toHaveLength(24);
	expect(html).toContain("24 of 200 device cards shown");
	expect(html).toContain("Every device found here has a card of its own.");
});

it("shows confirmed current playback with a media link, and nothing when no stream is reported", () => {
	const plex: Provider = {
		id: "provider-plex",
		driver: "plex",
		name: "Synthetic Plex",
		baseUrl: "http://192.0.2.30:32400",
		updatedAt: "2026-01-10T12:00:00.000Z",
		reading: {
			ok: true,
			checkedAt: "2026-01-10T12:00:00.000Z",
			detail: "1 stream",
			items: [
				{
					id: "plex:stream:synthetic",
					name: "Synthetic feature",
					kind: "stream",
					status: "Playing",
					progress: 40,
				},
			],
		},
	};
	const html = renderToStaticMarkup(
		<SmartHome
			providers={[provider, plex]}
			sample={false}
			{...callbacks}
			onMedia={() => undefined}
		/>,
	);
	expect(html).toContain('aria-labelledby="smart-now-playing"');
	expect(html).toContain("Synthetic feature");
	expect(html).toContain("Playing · Synthetic Plex");
	const empty = renderToStaticMarkup(
		<SmartHome
			providers={[provider]}
			sample={false}
			{...callbacks}
			onMedia={() => undefined}
		/>,
	);
	expect(empty).not.toContain("smart-now-playing");
	expect(empty).not.toContain("Synthetic feature");
});

it("makes the administrator's states-off choice visible", () => {
	const reading = provider.reading;
	if (!reading) throw new Error("fixture reading missing");
	const html = renderToStaticMarkup(
		<SmartHome
			providers={[
				{
					...provider,
					homeStates: false,
					reading: {
						...reading,
						items: reading.items.map(({ detail: _detail, ...item }) => item),
					},
				},
			]}
			sample={false}
			{...callbacks}
		/>,
	);
	expect(html).toContain(
		"What devices are doing is not saved for this connection",
	);
	expect(html).not.toContain("80%");
	expect(html).not.toContain("3 active");
});

it("filters only returned reading fields", () => {
	expect(filterHomeItems(provider, "living").map((item) => item.name)).toEqual([
		"Living room",
		"Lamps",
	]);
	expect(
		filterHomeItems(provider, "2 active").map((item) => item.name),
	).toEqual(["Lights"]);
	expect(filterHomeItems(provider, "")).toHaveLength(5);
	expect(filterHomeItems(provider, "not-returned")).toEqual([]);
});

it("makes aggregate-only, failed, unchecked and unavailable states explicit", () => {
	const reading = provider.reading;
	if (!reading) throw new Error("fixture reading missing");
	const aggregate = renderToStaticMarkup(
		<SmartHome
			providers={[
				{
					...provider,
					reading: {
						...reading,
						items: reading.items.filter((item) => item.kind !== "room"),
					},
				},
			]}
			sample={false}
			{...callbacks}
		/>,
	);
	expect(aggregate).toContain("Rooms are off for this connection");
	expect(aggregate).toContain("People, device trackers and presence states");

	const failedReading = renderToStaticMarkup(
		<SmartHome
			providers={[
				{
					...provider,
					reading: {
						ok: false,
						checkedAt: "2026-01-10T12:05:00.000Z",
						detail: "Synthetic check failed",
						items: [],
					},
				},
			]}
			sample={false}
			{...callbacks}
		/>,
	);
	expect(failedReading).toContain(
		"Last check failed · Device state unavailable",
	);
	expect(failedReading).toContain("Synthetic check failed");

	const checked = (checkedAt: string) =>
		renderToStaticMarkup(
			<SmartHome
				providers={[{ ...provider, reading: { ...reading, checkedAt } }]}
				sample={false}
				{...callbacks}
			/>,
		);
	expect(checked("2026-01-10T12:00:00.000Z")).toContain(
		"Reading is out of date · States may have changed",
	);
	expect(checked(new Date().toISOString())).not.toContain("out of date");

	const unchecked = renderToStaticMarkup(
		<SmartHome
			providers={[{ ...provider, reading: undefined }]}
			sample={false}
			{...callbacks}
		/>,
	);
	expect(unchecked).toContain("Not checked · No device readings are available");

	const loading = renderToStaticMarkup(
		<SmartHome providers={[]} sample={false} {...callbacks} busy />,
	);
	expect(loading).toContain('aria-busy="true"');
	expect(loading).toContain("Loading saved Home Assistant connections");

	const empty = renderToStaticMarkup(
		<SmartHome providers={[]} sample={false} {...callbacks} />,
	);
	expect(empty).toContain("No Home Assistant connection");

	const unavailable = renderToStaticMarkup(
		<SmartHome providers={[]} sample={false} {...callbacks} failed />,
	);
	expect(unavailable).toContain('role="alert"');
	expect(unavailable).toContain("Smart home readings unavailable");
});

it("keeps movie scene values explicitly simulated and local to the demo", () => {
	const html = renderToStaticMarkup(
		<SmartHome providers={[]} sample={true} {...callbacks} />,
	);

	expect(html).toContain("Simulated demo · No reading timestamp");
	expect(html).toContain("No devices are contacted and no requests are sent");
	expect(html).toContain("Evening");
	expect(html).toContain("80%");
	expect(html).toContain("Start movie night");
	expect(demoScene(true)).toMatchObject({
		name: "Movie night",
		lamps: "15%",
		shades: "Closed",
		action: "Restore previous scene",
	});
});

it("confirms a scene with what it switches, and claims only what was reported", () => {
	const job: SceneJob = {
		id: "job",
		action: "home_turn_on_scene",
		actor: "hub-ai",
		status: "pending",
		planHash: "0".repeat(64),
		expiresAt: "2026-01-10T12:00:00.000Z",
		canReject: true,
		input: { providerId: "provider-home", sceneId: "scene.movie_night" },
		result: null,
		steps: [],
	};
	const view = (props: Partial<Parameters<typeof SceneControlView>[0]>) =>
		renderToStaticMarkup(
			<SceneControlView
				list={{
					connections: [
						{
							providerId: "provider-home",
							providerName: "Home hub",
							controlsEnabled: true,
							checkedAt: null,
						},
					],
					scenes: [
						{
							providerId: "provider-home",
							sceneId: "scene.movie_night",
							name: "Movie night",
							changes: "lock.front_door, light.lamps, +2 more",
							kinds: "lock, group, switch",
							known: true,
							reachable: true,
						},
					],
				}}
				jobs={[]}
				failed={false}
				busy={false}
				working={false}
				notice=""
				onAccess={() => undefined}
				onPropose={() => undefined}
				onReview={() => undefined}
				onConfirm={() => undefined}
				onDismiss={() => undefined}
				onClose={() => undefined}
				{...props}
			/>,
		);
	expect(view({})).toContain('aria-label="Turn on Movie night"');
	const plan = view({ plan: job });
	// A pending approval is marked, so a short widget keeps it in view.
	expect(view({})).not.toContain("data-urgent");
	expect(view({ jobs: [job] })).toContain("data-urgent");
	expect(plan).toContain("data-urgent");
	expect(plan).toContain("Front door (lock), Lamps (light), +2 more");
	expect(plan).toContain("This scene operates a lock.");
	expect(plan).toContain("It runs a group or a script");
	expect(plan).toContain("cannot tell whether one of");
	expect(plan).not.toContain('disabled=""');
	// What could not be read again is not confirmed from the older list.
	expect(view({ plan: job, failed: true })).toMatch(
		/what is shown may be old.*disabled=""/s,
	);
	// A failed check leaves nothing to confirm.
	expect(view({ plan: job, list: { connections: [], scenes: [] } })).toMatch(
		/Not known now.*Check the connection first.*disabled=""/s,
	);
	expect(plan).toContain("Hub AI");

	const outcome = (change: Partial<SceneJob>) =>
		sceneOutcome({ ...job, ...change }).title;
	const sent = [{ name: "apply", status: "accepted" }];
	expect(outcome({ status: "succeeded", steps: sent })).toBe("Scene turned on");
	expect(outcome({ status: "failed", steps: sent })).toBe(
		"Scene not turned on",
	);
	expect(outcome({ status: "unverified", steps: sent })).toBe("Not confirmed");
	expect(outcome({ status: "running", steps: sent })).toBe("Not confirmed");
	expect(outcome({ status: "stale" })).toBe("Nothing was sent");
	expect(view({ done: { ...job, status: "succeeded" } })).not.toMatch(
		/restore/i,
	);
	expect(
		renderToStaticMarkup(
			<SmartHome providers={[provider]} sample={false} {...callbacks} />,
		),
	).not.toContain("Allow scenes");
});
