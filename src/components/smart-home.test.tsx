import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { demoScene, filterHomeItems, SmartHome } from "#/components/smart-home";
import type { Provider } from "#/lib/adapters/providers";

const provider: Provider = {
	id: "provider-home",
	driver: "home-assistant",
	name: "Home hub",
	baseUrl: "http://192.0.2.20:8123",
	updatedAt: "2026-01-10T11:00:00.000Z",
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
	expect(html).toContain('aria-label="Inspect Living room reading"');
	expect(html).toContain('aria-label="Inspect Scenes reading"');
	expect(html).toContain('aria-label="Inspect Climate reading"');
	expect(html).toContain("4 entities · 2 active");
	expect(html).not.toContain("Room-level names and states are not included");
	expect(html).not.toContain("Start movie night");
});

it("filters only returned reading fields", () => {
	expect(filterHomeItems(provider, "living").map((item) => item.name)).toEqual([
		"Living room",
	]);
	expect(
		filterHomeItems(provider, "2 active").map((item) => item.name),
	).toEqual(["Lights"]);
	expect(filterHomeItems(provider, "")).toHaveLength(4);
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
	expect(aggregate).toContain("Room-level names and states are not included");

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
