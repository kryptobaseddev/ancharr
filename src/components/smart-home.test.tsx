import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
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

it("renders confirmed lights, rooms, scenes and timestamps with inspect selectors", () => {
	const html = renderToStaticMarkup(
		<SmartHome providers={[provider]} sample={false} {...callbacks} />,
	);

	expect(html).toContain(
		"Latest confirmed Home Assistant readings · Read only",
	);
	expect(html).toContain('dateTime="2026-01-10T12:00:00.000Z"');
	expect(html).toContain('aria-label="Inspect Lights reading"');
	expect(html).toContain('aria-label="Living room"');
	expect(html).toContain('aria-label="Inspect Lamps reading"');
	expect(html).toContain('aria-label="Inspect Scenes reading"');
	expect(html).toContain('aria-label="Inspect Climate reading"');
	expect(html).toContain("4 entities · 2 active");
	expect(html).toContain("4 entities · 3 active");
	expect(html).toContain("80%");
	expect(html).toContain(
		"People, device trackers and presence states are never saved",
	);
	expect(html).not.toContain("What devices are doing is not saved");
	expect(html).not.toContain("Start movie night");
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
