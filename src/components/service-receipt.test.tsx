import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { dxp8800Inventory as inventory } from "./add-device.fixture";
import { AddService } from "./add-service";
import {
	recordRoute,
	routeSettled,
	type ServiceReceipt,
} from "./device-receipt";
import type { HubService } from "./hub-data";
import type { RouteJob, RoutePreview } from "./route-setup-plan";
import { appConnections, serviceReceiptLines } from "./service-receipt";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const at = "2026-01-02T03:00:00Z";
const now = Date.parse("2026-01-02T04:00:00Z");
const host = inventory.hosts?.find(({ id }) => id === "nas");
if (!host) throw new Error("fixture");
const service: HubService = {
	id: "sonarr2",
	name: "Sonarr 4K",
	category: "Media",
	host: "nas",
	ip: host.ip,
	port: 8990,
	url: `http://${host.ip}:8990`,
	container: "sonarr-4k",
};
const saved: ServiceReceipt = {
	key: "blank",
	service,
	at,
	job: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0a",
	label: "tv4k",
};
const connection = (
	driver: Provider["driver"],
	baseUrl: string,
	items?: Partial<ReadingItem>[] | "failed",
	checkedAt = at,
) =>
	({
		id: `${driver}-${baseUrl}`,
		driver,
		name: driver === "docker" ? "NAS Docker" : "TV",
		baseUrl,
		...(items && {
			reading: {
				ok: items !== "failed",
				checkedAt,
				detail: "",
				items: items === "failed" ? [] : items,
			},
		}),
	}) as Provider;
const docker = (state?: string, health = "none", checkedAt = at) =>
	connection(
		"docker",
		`http://${host.ip}:2375`,
		[
			{
				id: "docker:container:1",
				name: "sonarr-4k",
				kind: "container",
				status: state ?? "unknown",
				labels: { ...(state && { state }), health },
			},
		],
		checkedAt,
	);
const app = (items?: Partial<ReadingItem>[] | "failed", checkedAt = at) =>
	connection("sonarr", `http://${host.ip}:8990`, items, checkedAt);
const lines = (
	providers: Provider[] | undefined,
	receipt = saved,
	current: HubService | undefined = service,
) => {
	const all = serviceReceiptLines({
		receipt,
		service: current,
		host,
		providers,
		sample: false,
		now,
	});
	return Object.fromEntries(all.map((line) => [line.id, line]));
};

const preview: RoutePreview = {
	input: {
		targetType: "service",
		targetId: "sonarr2",
		label: "tv4k",
		dnsProviderId: "dns",
		proxy: { providerId: "npm", accessListId: 1, certificateId: 2 },
	},
	fqdn: "tv4k.lab.example",
	recordIp: "192.0.2.10",
	upstream: service.url ?? "",
	zone: "lab.example",
	dns: "create",
	proxy: "create",
	canApply: true,
	revision: "a".repeat(64),
};
const job = {
	id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0b",
	planHash: "b".repeat(64),
	status: "succeeded",
	steps: [],
	result: {
		targetType: "service",
		targetId: "sonarr2",
		fqdn: "tv4k.lab.example",
		recordIp: "192.0.2.10",
		upstream: service.url ?? "",
		zone: "lab.example",
		dns: "create",
		proxy: "create",
		outcome: "succeeded",
		guidance: "",
		kbRecorded: true,
		verifiedAt: at,
	},
} as RouteJob;

it("says of the container only what the last Docker check on its device says", () => {
	const container = (...providers: Provider[]) => lines(providers).container;
	expect(container(docker("running"))).toMatchObject({
		state: "done",
		detail: "NAS Docker · sonarr-4k",
		at,
	});
	expect(container(docker("exited"))).toMatchObject({
		state: "attention",
		detail: "NAS Docker: sonarr-4k is exited",
	});
	expect(container(docker("running", "unhealthy")).state).toBe("attention");
	expect(container(docker()).state).toBe("open");
	expect(
		container(docker("running", "none", "2025-12-01T00:00:00Z")).state,
	).toBe("open");
	expect(
		container(connection("docker", `http://${host.ip}:2375`, [])),
	).toMatchObject({
		state: "attention",
		detail: "NAS Docker has no container named sonarr-4k.",
	});
	expect(
		container(connection("docker", `http://${host.ip}:2375`, "failed")).state,
	).toBe("failed");
	expect(container(connection("docker", `http://${host.ip}:2375`)).state).toBe(
		"open",
	);
	// The same name on another machine is another container.
	expect(
		container({ ...docker("running"), baseUrl: "http://192.0.2.99:2375" }),
	).toMatchObject({
		state: "open",
		detail: "No Docker connection reports this device yet.",
	});
	// A name may lead through a proxy on this device to Docker on another one.
	expect(
		container({
			...docker("running"),
			baseUrl: "https://docker.lab.example",
			address: host.ip,
		}).state,
	).toBe("open");
	expect(container(docker("running"), docker("exited")).state).toBe(
		"attention",
	);
	expect(container(docker("running", "starting")).state).toBe("open");
	expect(lines(undefined).container.state).toBe("open");
	expect(
		lines([docker("running")], saved, { ...service, container: undefined })
			.container.state,
	).toBe("skipped");
});

it("calls the first check done only when the connection to this very app answered", () => {
	const check = (...providers: Provider[]) => lines(providers).check;
	expect(check(app([]))).toMatchObject({ state: "done", at });
	expect(check(app("failed")).state).toBe("failed");
	expect(check(app()).state).toBe("open");
	expect(check(app([], "2025-12-01T00:00:00Z")).state).toBe("open");
	expect(check(docker("running")).detail).toBe(
		"Ancharr has no connection to Sonarr 4K yet.",
	);
	// Another port is another app; a recorded private name is this one.
	const other = connection("sonarr", `http://${host.ip}:8989`, []);
	const named = connection("sonarr", "https://tv4k.lab.example", []);
	expect(appConnections(service, host, [other, named])).toEqual([]);
	const recorded = { ...service, domain: "tv4k.lab.example" };
	expect(appConnections(recorded, host, [named])).toEqual([named]);
	// One name can serve several apps, each on its own port.
	const radarr = connection("radarr", "https://tv4k.lab.example:7878", []);
	expect(appConnections(recorded, host, [radarr])).toEqual([]);
	// A good answer never hides a bad one, and a time to come proves nothing.
	expect(check(app([]), app("failed")).state).toBe("failed");
	expect(check(app([], "2026-01-03T00:00:00Z")).state).toBe("open");
});

it("shows Bazarr subtitle values with the receipt check age only when reported", () => {
	const bazarr = (items?: Partial<ReadingItem>[] | "failed", checkedAt = at) =>
		connection("bazarr", `http://${host.ip}:8990`, items, checkedAt);
	const activity: Partial<ReadingItem>[] = [
		{
			id: "bazarr:wanted:movies",
			name: "Movie subtitles",
			kind: "library",
			status: "7 missing",
		},
		{
			id: "bazarr:wanted:episodes",
			name: "Episode subtitles",
			kind: "library",
			status: "3 missing",
		},
	];
	expect(lines([bazarr(activity)]).check).toMatchObject({
		state: "done",
		detail:
			"TV answered. Movie subtitles: 7 missing · Episode subtitles: 3 missing",
		at,
	});
	const stale = lines([bazarr(activity, "2025-12-01T00:00:00Z")]).check;
	expect(stale.state).toBe("open");
	expect(stale.detail).toContain("7 missing");
	expect(stale.at).toBe("2025-12-01T00:00:00Z");
	expect(lines([bazarr([])]).check.detail).toBe("TV answered.");
	expect(lines([bazarr("failed")]).check.detail).not.toContain("7 missing");
});

it("takes the private address and HTTPS only from the route's own result", () => {
	expect(lines([])).toMatchObject({
		saved: { state: "done", at },
		address: { state: "open" },
		https: { state: "open" },
	});
	const done = recordRoute(saved, preview, job);
	expect(lines([], done)).toMatchObject({
		address: { state: "done", detail: "tv4k.lab.example → 192.0.2.10", at },
		https: { state: "done", at },
	});
	const failed = recordRoute(saved, preview, "The DNS server refused.");
	expect(lines([], failed).address).toMatchObject({
		state: "failed",
		detail: "The DNS server refused.",
	});
	// A device with the same ID is another target.
	const input = { ...preview.input, targetType: "host" as const };
	expect(recordRoute(saved, { ...preview, input }, job)).toBe(saved);
	// Closing forgets the receipt only when no route is waiting.
	expect(routeSettled(done, false)).toBe(true);
	expect(routeSettled(failed, false)).toBe(false);
	expect(routeSettled(saved, false)).toBe(false);
	expect(routeSettled({ ...saved, label: "" }, false)).toBe(true);
});

it("shows only examples in the sample", () => {
	const all = serviceReceiptLines({
		receipt: { ...saved, at: undefined },
		service,
		host,
		sample: true,
	});
	expect(all.map(({ state }) => state)).toEqual(Array(5).fill("example"));
});

it("uses two desktop columns for a completed service receipt and no grid without one", () => {
	const view = (receipt?: ServiceReceipt) =>
		renderToStaticMarkup(
			<AddService
				inventory={{
					...inventory,
					services: [...(inventory.services ?? []), service],
				}}
				sample={false}
				receipt={receipt}
				onReceipt={() => {}}
				providers={[]}
				onSaved={async () => {}}
				onView={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	const html = view(saved);
	expect(html).toContain("data-service-receipt");
	expect(html).toContain("lg:grid-cols-2");
	expect(html).toContain("View services");
	expect(view(undefined)).not.toContain("data-service-receipt");
});

it("starts each open part from the receipt and opens the page that shows the app", async () => {
	const onSetupRoute = vi.fn();
	const onConnections = vi.fn();
	const onView = vi.fn();
	const render = async (providers: Provider[]) => {
		let tree: ReturnType<typeof create> | undefined;
		await act(async () => {
			tree = create(
				<AddService
					inventory={{
						...inventory,
						services: [...(inventory.services ?? []), service],
					}}
					sample={false}
					receipt={saved}
					onReceipt={() => {}}
					providers={providers}
					onSaved={async () => {}}
					onSetupRoute={onSetupRoute}
					onConnections={onConnections}
					onView={onView}
					onUnauthorized={() => {}}
				/>,
			);
		});
		return (text: string) =>
			tree?.root
				.findAllByType("button")
				.find(({ props }) => props.children === text)
				?.props.onClick();
	};
	const empty = await render([]);
	empty("Set up private address");
	expect(onSetupRoute).toHaveBeenCalledWith(service, "tv4k");
	empty("Connect the app");
	empty("Check the Docker connection");
	expect(onConnections).toHaveBeenCalledTimes(2);
	empty("View services");
	(await render([app([])]))("View queue");
	(await render([connection("plex", `http://${host.ip}:8990`, [])]))(
		"View media",
	);
	expect(onView.mock.calls).toEqual([["services"], ["downloads"], ["media"]]);
});
