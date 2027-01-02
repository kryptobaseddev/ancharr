import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { Provider, Reading, ReadingItem } from "#/lib/adapters/providers";
import { Traffic } from "./hub-panels";
import { ConnectedServices } from "./network-tables";
import {
	AvailableContainers,
	NasRoute,
	NasSummary,
	NetworkAdapters,
} from "./summary-cards";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const now = Date.now();
const connection = (
	driver: Provider["driver"],
	name: string,
	ip: string,
	items?: ReadingItem[],
	reading: Partial<Reading> = {},
): Provider => ({
	id: name,
	driver,
	name,
	baseUrl: `http://${ip}:81`,
	updatedAt: new Date(now).toISOString(),
	...(items && {
		reading: {
			ok: true,
			checkedAt: new Date(now - 2 * 3_600_000).toISOString(),
			detail: "",
			items,
			...reading,
		},
	}),
});
const item = (
	kind: ReadingItem["kind"],
	name: string,
	rest: Partial<ReadingItem> = {},
): ReadingItem => ({
	id: `${kind}:${name}`,
	name,
	kind,
	status: "online",
	...rest,
});
const hosts = [
	{ id: "gate", name: "Gateway", role: "proxy", ip: "192.168.1.10" },
	{ id: "nas", name: "Media NAS", role: "nas", ip: "192.168.1.42" },
];
const services = [
	{
		id: "tv",
		name: "Series app",
		category: "Media",
		host: "nas",
		ip: "192.168.1.42",
		port: 8989,
		url: "http://192.168.1.42:8989",
		container: "sonarr",
	},
];
const model = (providers: Provider[], rest = {}) => ({
	sample: false,
	isAdmin: true,
	busy: false,
	failed: false,
	notice: "",
	providers,
	...rest,
});
const words = (node: React.ReactNode) =>
	renderToStaticMarkup(node)
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

const proxy = connection("npm", "Proxy", "192.168.1.10", [
	item("route", "tv.home.example", { detail: "http://192.168.1.42:8989" }),
	item("route", "old.home.example", {
		detail: "https://192.168.1.42:9443",
		status: "disabled",
	}),
	item("route", "nas.home.example", {
		detail: "https://192.168.1.42:9443",
		labels: { tls: "on" },
	}),
]);
const dns = (address: string) =>
	connection("pihole", "Resolver", "192.168.1.2", [
		item("dns", "nas.home.example", { status: "local", detail: address }),
	]);
const networkItem = (
	id: string,
	upload: number,
	download: number,
	minutesAgo = 1,
): ReadingItem =>
	item("device", id, {
		labels: {
			networkUploadBytesPerSecond: String(upload),
			networkDownloadBytesPerSecond: String(download),
			networkAt: new Date(now - minutesAgo * 60_000).toISOString(),
		},
	});
const trafficText = (providers: Provider[]) =>
	words(<Traffic providers={providers} now={now} />);
const historyNetworkItem = (
	upload: (number | null)[],
	download: (number | null)[],
) => {
	const hex = (values: (number | null)[]) =>
		values
			.map((value) =>
				value === null ? "ff" : value.toString(16).padStart(2, "0"),
			)
			.join("");
	return item("device", "nas", {
		labels: {
			networkUploadBytesPerSecond: "1000000",
			networkDownloadBytesPerSecond: "2000000",
			networkAt: new Date(now - 60_000).toISOString(),
			networkUploadHistory: hex(upload),
			networkDownloadHistory: hex(download),
			networkHistoryAt: new Date(now - 60_000).toISOString(),
		},
	});
};
const trafficMarkup = (history: ReadingItem, at = now) =>
	renderToStaticMarkup(
		<Traffic
			providers={[connection("beszel", "Home Beszel", "192.0.2.20", [history])]}
			now={at}
		/>,
	);
const seriesCount = (markup: string, series: string) =>
	(markup.match(new RegExp(`data-series="${series}"`, "g")) ?? []).length;

it("shows summed per-system Beszel byte rates with source and age, never sample values", () => {
	const text = trafficText([
		connection("beszel", "Home Beszel", "192.0.2.20", [
			networkItem("nas", 1_000_000, 2_000_000),
			networkItem("compute", 1_000_000, 1_000_000),
			networkItem("switched-off", 9_000_000, 9_000_000, 30),
		]),
	]);
	expect(text).toContain("Download 3 MB/s Upload 2 MB/s");
	expect(text).toContain(
		"Home Beszel · 2 devices, including traffic between them · Reported 1 min ago",
	);
	expect(text).not.toMatch(/84\.2|12\.6|9 ms|Last hour/);
});

it("explains missing traffic and marks an old 1m reading without inventing values", () => {
	expect(trafficText([])).toContain(
		"Connect Beszel to see download and upload speed.",
	);
	expect(trafficText([])).not.toMatch(/MB\/s|Mbps|9 ms/);
	const configured = connection("beszel", "Home Beszel", "192.0.2.20", []);
	expect(trafficText([configured])).toContain(
		"The last Beszel check brought no network speed.",
	);
	const stale = trafficText([
		connection(
			"beszel",
			"Home Beszel",
			"192.0.2.20",
			[networkItem("nas", 1_000_000, 2_000_000, 48 * 60)],
			{ checkedAt: new Date(now - 48 * 3_600_000).toISOString() },
		),
	]);
	expect(stale).toContain("Out of date");
	expect(stale).toContain("Download 2 MB/s Upload 1 MB/s");
	// A fresh check of a Beszel that stopped recording is not current either.
	expect(
		trafficText([
			connection(
				"beszel",
				"Home Beszel",
				"192.0.2.20",
				[networkItem("nas", 1_000_000, 2_000_000, 30)],
				{ checkedAt: new Date(now).toISOString() },
			),
		]),
	).toContain("Reported 30 min ago · Out of date");
});

it("draws full and partial desktop history with gaps, and no line without records", () => {
	const full = trafficMarkup(
		historyNetworkItem(Array<number>(60).fill(100), Array<number>(60).fill(50)),
	);
	expect(seriesCount(full, "download")).toBe(1);
	expect(seriesCount(full, "upload")).toBe(1);
	expect(full).toContain("Last hour");
	expect(full).toContain("hidden h-[98px] w-full md:block");
	expect(full).toContain(
		new Date(now - 60 * 60_000).toLocaleTimeString([], {
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}),
	);
	expect(full).toContain(
		new Date(now - 60_000).toLocaleTimeString([], {
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}),
	);

	// The same hour read much later is no longer the last one.
	const late = trafficMarkup(
		historyNetworkItem(Array<number>(60).fill(100), Array<number>(60).fill(50)),
		now + 2 * 60 * 60_000,
	);
	expect(late).toContain("Reported 2 h ago");
	expect(late).not.toContain("<svg");
	expect(late).not.toContain("Last hour");

	const upload = Array<number | null>(60).fill(null);
	const download = Array<number | null>(60).fill(null);
	upload[0] = 100;
	upload[1] = 100;
	upload[30] = 100;
	download[0] = 50;
	download[1] = 50;
	download[30] = 50;
	const partial = trafficMarkup(historyNetworkItem(upload, download));
	expect(seriesCount(partial, "download")).toBe(2);
	expect(seriesCount(partial, "upload")).toBe(2);

	expect(partial).toContain("Last hour");
	const started = Array<number | null>(60).fill(100).fill(null, 0, 40);
	expect(trafficMarkup(historyNetworkItem(started, started))).toContain(
		`Since ${new Date(now - 20 * 60_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`,
	);

	// Two computers: a missed minute is a gap, one that went off leaves the sum.
	const steady = Array<number | null>(60).fill(100);
	const two = (second: (number | null)[]) =>
		renderToStaticMarkup(
			<Traffic
				providers={[
					connection("beszel", "Home Beszel", "192.0.2.20", [
						historyNetworkItem(steady, steady),
						{ ...historyNetworkItem(second, second), id: "device:other" },
					]),
				]}
				now={now}
			/>,
		);
	expect(seriesCount(two(steady), "upload")).toBe(1);
	expect(seriesCount(two([...steady].fill(null, 30, 31)), "upload")).toBe(2);
	expect(seriesCount(two([...steady].fill(null, 30)), "upload")).toBe(1);
	expect(seriesCount(two([...steady].fill(null)), "upload")).toBe(1);

	const missing = trafficMarkup(
		historyNetworkItem(
			Array<number | null>(60).fill(null),
			Array<number | null>(60).fill(null),
		),
	);
	expect(seriesCount(missing, "download")).toBe(0);
	expect(seriesCount(missing, "upload")).toBe(0);
	expect(missing).not.toContain("<svg");
});

const route = (providers: Provider[], rest = {}, recorded = hosts) =>
	words(
		<NasRoute
			model={model(providers, rest)}
			hosts={recorded}
			services={services}
			select={vi.fn()}
			now={now}
		/>,
	);

it("shows the way to the NAS itself, never the one to an app on it", () => {
	const text = route([proxy, dns("192.168.1.10")]);
	expect(text).toContain(
		"Route to Media NAS Oldest check 2 h ago nas.home.example",
	);
	expect(text).toContain("DNS: 192.168.1.10");
	expect(text).toContain("192.168.1.10 · HTTPS on");
	expect(text).toContain("192.168.1.42:9443");
	expect(text).not.toMatch(/tv\.home|old\.home|verified|trusted/i);
	expect(route([proxy, dns("192.168.1.99")])).toContain(
		"nas.home.example points to 192.168.1.99. Ancharr reaches this proxy at 192.168.1.10.",
	);
	expect(route([proxy])).toContain("No DNS server is connected");
	const failed = { ...dns(""), reading: { ...dns("").reading, ok: false } };
	expect(route([proxy, failed as Provider])).toMatch(
		/DNS is unknown until a check succeeds.*Resolver: Last check failed/,
	);
	const old = dns("192.168.1.10");
	if (old.reading) old.reading.checkedAt = "2026-01-01T00:00:00Z";
	expect(route([proxy, old])).toMatch(
		/Oldest check.*DNS: 192\.168\.1\.10.*Resolver: Reading is out of date/,
	);
});

it("tells a missing, unchecked, failed and unreadable route apart", () => {
	const at = (items?: ReadingItem[], reading?: Partial<Reading>) =>
		route([connection("npm", "Proxy", "192.168.1.10", items, reading)]);
	expect(at([])).toContain("No route to Media NAS in the last check.");
	expect(at()).toMatch(/unknown until.*Proxy: Not checked yet/);
	expect(at([], { ok: false })).toMatch(/unknown until.*Last check failed/);
	expect(
		at(proxy.reading?.items, { checkedAt: "2026-01-01T00:00:00Z" }),
	).toMatch(/nas\.home\.example.*Reading is out of date/);
	expect(route([])).toContain("Connect NGINX Proxy Manager, Caddy or Traefik");
	expect(route([], { isAdmin: false })).toContain("No reverse proxy");
	expect(route([proxy], { failed: true, notice: "Unavailable." })).toBe(
		"Route to Media NAS Unavailable.",
	);
	expect(route([proxy], {}, [hosts[0]])).toBe("");
});

it("omits connection cadence where it was not requested or no connection exists", () => {
	const scheduled = {
		...proxy,
		schedule: {
			intervalMinutes: 60 as const,
			nextAt: new Date(now).toISOString(),
			failures: 0,
		},
	};
	const shown = words(
		<NetworkAdapters
			title="Hub connections"
			model={model([scheduled])}
			showSchedule
		/>,
	);
	expect(shown).toContain("Connection checks · Every hour");
	const hidden = words(
		<NetworkAdapters title="Adapters" model={model([scheduled])} />,
	);
	expect(hidden).not.toContain("Connection checks");
	const empty = words(
		<NetworkAdapters title="Hub connections" model={model([])} showSchedule />,
	);
	expect(empty).toContain("Connect your DNS server");
	expect(empty).not.toMatch(/Every |Automatic connection checks/);
});

it("counts what each network connection reported, and only that", () => {
	const text = words(
		<NetworkAdapters
			title="Adapters"
			now={now}
			model={model([
				proxy,
				connection("technitium", "Names", "192.168.1.2", [
					{
						...item("dns", "home.example"),
						id: "zone:home.example",
						labels: { records: "read" },
					},
					item("dns", "nas.home.example"),
				]),
				connection("technitium", "Unread", "192.168.1.3", [
					{ ...item("dns", "home.example"), id: "zone:home.example" },
				]),
				connection("tailscale", "Mesh", "100.64.0.1", [], { ok: false }),
				connection("caddy", "Edge", "192.168.1.11"),
				connection("plex", "Plex", "192.168.1.42", []),
			])}
		/>,
	);
	expect(text).toContain("Proxy HTTPS routes · 3 routes Checked 2 h ago");
	expect(text).toContain("Names Private DNS · 1 record Checked 2 h ago");
	expect(text).toContain("Unread Private DNS Checked 2 h ago");
	expect(text).toContain("Mesh Private mesh Last check failed");
	expect(text).toContain("Edge HTTPS routes Not checked yet");
	expect(text).not.toContain("Plex");

	const catalogText = words(
		<NetworkAdapters
			title="Adapters"
			now={now}
			model={model([
				connection("adguard", "AdGuard", "192.168.1.4", [
					item("service", "DNS protection"),
					item("dns", "nas.home.example", {
						status: "local",
						detail: "192.168.1.10",
					}),
					item("dns", "exempt.home.example", {
						status: "exception",
						detail: "Preserve upstream A records",
						labels: { type: "A", exception: "true" },
					}),
				]),
				connection("traefik", "Edge Traefik", "192.168.1.10", [
					item("route", "nas.home.example", {
						detail: "https://192.168.1.42:9443",
						labels: {
							tls: "on",
							upstream: "https://192.168.1.42:9443",
							truncated: "true",
						},
					}),
				]),
				connection("traefik", "Internal Only", "192.168.1.12", [
					{
						id: "traefik:truncated",
						name: "Traefik routes",
						kind: "service",
						status: "Partial",
						labels: { truncated: "true" },
					},
				]),
			])}
		/>,
	);
	expect(catalogText).toContain(
		"AdGuard Private DNS · 1 record Checked 2 h ago",
	);
	expect(catalogText).toContain(
		"Edge Traefik HTTPS routes · 1+ route Checked 2 h ago",
	);
	expect(catalogText).toContain("Internal Only HTTPS routes Checked 2 h ago");

	const traefikNas = route([
		connection("traefik", "Edge Traefik", "192.168.1.10", [
			item("route", "nas.home.example", {
				detail: "https://192.168.1.42:9443",
				labels: { tls: "on", upstream: "https://192.168.1.42:9443" },
			}),
		]),
		connection("adguard", "AdGuard", "192.168.1.4", [
			item("dns", "nas.home.example", {
				status: "local",
				detail: "192.168.1.10",
				labels: { type: "A" },
			}),
		]),
	]);
	expect(traefikNas).toContain("Route to Media NAS");
	expect(traefikNas).toContain("Edge Traefik");
	expect(traefikNas).toContain("DNS: 192.168.1.10");
});

it("keeps the NAS route truthful when AdGuard passes a name upstream", () => {
	const text = route([
		proxy,
		connection("adguard", "AdGuard", "192.168.1.4", [
			item("dns", "*.home.example", {
				status: "local",
				detail: "192.168.1.99",
				labels: { type: "A" },
			}),
			item("dns", "nas.home.example", {
				status: "exception",
				detail: "Pass through to upstream",
				labels: { type: "CNAME", exception: "true" },
			}),
		]),
	]);
	expect(text).toContain("Route to Media NAS");
	expect(text).toContain(
		"nas.home.example has no record in the saved DNS readings",
	);
	expect(text).not.toContain("192.168.1.99");
});

it("sums up the NAS from its record and its connections", () => {
	const summary = (providers: Provider[], rest = {}) =>
		words(
			<NasSummary
				model={model(providers, rest)}
				inventory={{
					hosts: [hosts[0], { ...hosts[1], url: "https://nas.home.example" }],
					services,
				}}
				select={vi.fn()}
				now={now}
			/>,
		);
	const docker = connection("docker", "Engine", "192.168.1.42", [
		item("container", "sonarr"),
		item("container", "redis"),
	]);
	const text = summary([
		docker,
		connection("ugreen", "Storage", "192.168.1.42"),
	]);
	expect(text).toContain("Management address nas.home.example");
	expect(text).toContain("Docker 2 containers");
	expect(text).toContain("Engine check 2 h ago");
	expect(text).toContain("Storage check Not checked yet");
	expect(summary([])).toMatch(
		/Docker 1 recorded container No connection reports this device yet\.$/,
	);
	expect(summary([docker], { failed: true, notice: "Unavailable." })).toMatch(
		/Unavailable\.$/,
	);
});

it("sums up a device whose role says storage before anything reports it", () => {
	const summary = (role: string) =>
		words(
			<NasSummary
				model={model([])}
				inventory={{ hosts: [hosts[0], { ...hosts[1], role }], services }}
				select={vi.fn()}
				now={now}
			/>,
		);
	for (const role of ["Storage", "UGREEN", "Synology", "DSM", "nas"])
		expect([role, summary(role)]).toEqual([
			role,
			expect.stringMatching(
				/^Media NAS details.*No connection reports this device yet\.$/,
			),
		]);
	for (const role of [
		"Synology router",
		"Storage network",
		"Not an Unraid NAS",
		"Homebridge on NAS",
		"Server",
		"Computer",
		"Unknown device",
	])
		expect([role, summary(role)]).toEqual([role, ""]);
});

it("never sums up NAS readings for a role that denies being a NAS", () => {
	const nas = connection("synology", "Storage", "192.168.1.42", []);
	const summary = (role: string, rest = {}) =>
		words(
			<NasSummary
				model={model([nas])}
				inventory={{ hosts: [{ ...hosts[1], role, ...rest }], services }}
				select={vi.fn()}
				now={now}
			/>,
		);
	expect(summary("nas")).toContain("Storage check");
	for (const role of ["NAS network", "Not a Synology NAS"]) {
		expect(summary(role)).toBe("");
		const recorded = summary(role, {
			volumes: [{ name: "Volume 1", status: "healthy" }],
		});
		expect(recorded).toContain("Media NAS details");
		expect(recorded).not.toContain("Storage check");
	}
});

it("opens the connection, the network and the containers its rows are about", () => {
	const names = [
		connection("technitium", "Names", "192.168.1.2"),
		connection("npm", "Proxy", "192.168.1.10"),
		connection("tailscale", "Mesh", "100.64.0.1"),
	];
	const adapters = (manage?: () => void) =>
		renderToStaticMarkup(
			<NetworkAdapters title="Adapters" model={model(names)} manage={manage} />,
		);
	const links = adapters(vi.fn());
	for (const name of ["Names", "Proxy", "Mesh"])
		expect(links).toMatch(
			new RegExp(`<a [^>]*href="#connections/${name}"[^>]*>${name}</a>`),
		);
	// Only administrators may open Connections.
	expect(adapters()).not.toContain("<a ");

	const nas = renderToStaticMarkup(
		<NasSummary
			model={model([
				connection("docker", "Engine", "192.168.1.42", [
					item("container", "sonarr"),
				]),
			])}
			inventory={{
				hosts: [{ ...hosts[1], url: "https://nas.home.example" }],
				services,
			}}
			select={vi.fn()}
			now={now}
		/>,
	);
	expect(nas).toMatch(/<a [^>]*href="#network"[^>]*>View network<\/a>/);
	expect(nas).toMatch(/<a [^>]*href="#containers"[^>]*>1 container<\/a>/);
});

it("offers running containers that no service is linked to", () => {
	const onLink = vi.fn();
	const running = (name: string, labels = {}) =>
		item("container", name, { labels: { state: "running", ...labels } });
	const engine = (items?: ReadingItem[], reading?: Partial<Reading>) =>
		connection("docker", "Engine", "192.168.1.42", items, reading);
	const card = (
		provider: Provider,
		link: typeof onLink | undefined = onLink,
	) => (
		<AvailableContainers
			model={model([provider])}
			services={services}
			onLink={link}
			onContainers={vi.fn()}
			now={now}
		/>
	);
	const found = engine([
		running("sonarr"),
		running("bazarr", { ports: "6767:6767" }),
		running("stopped", { state: "exited" }),
	]);
	const text = words(card(found));
	expect(text).toContain("Available on Engine");
	expect(text).toContain("bazarr Running · Not linked yet Add service");
	expect(text).not.toMatch(/sonarr|stopped/);
	const tree = create(<div />);
	act(() => tree.update(card(found)));
	act(() =>
		tree.root
			.findByProps({ "aria-label": "Add bazarr as a service" })
			.props.onClick(),
	);
	expect(onLink.mock.calls[0][0]).toMatchObject({
		container: "bazarr",
		port: "6767",
	});
	act(() => tree.unmount());
	// Members see what runs, without a way to add it.
	const member = renderToStaticMarkup(
		<AvailableContainers
			model={model([found], { isAdmin: false })}
			services={services}
			onContainers={vi.fn()}
			now={now}
		/>,
	);
	expect(member).toContain("bazarr");
	expect(member).not.toContain("Add service");
	expect(words(card(engine([running("sonarr")])))).toContain(
		"No running container is left to link",
	);
	expect(words(card(engine([], { ok: false })))).toMatch(
		/unknown until.*Last check failed/,
	);
	expect(
		words(
			card(engine(Array.from({ length: 10 }, (_, i) => running(`app${i}`)))),
		),
	).toContain("And 2 more on the Containers page.");
});

it("counts the queue and requests of an app only when it reported them", () => {
	const text = words(
		<ConnectedServices
			model={model([
				connection("sabnzbd", "SABnzbd", "192.168.1.42", [
					item("service", "Download queue"),
					item("transfer", "One"),
					item("transfer", "Two"),
				]),
				connection("overseerr", "Requests", "192.168.1.42", [
					item("request", "One"),
				]),
				connection(
					"radarr",
					"Radarr",
					"192.168.1.42",
					Array.from({ length: 50 }, (_, i) => item("transfer", `${i}`)),
				),
				connection("prowlarr", "Prowlarr", "192.168.1.42", []),
			])}
			hosts={hosts}
			services={services}
			open={vi.fn()}
			now={now}
		/>,
	);
	expect(text).toContain("2 in queue · Checked 2 h ago");
	expect(text).toContain("1 pending request · Checked 2 h ago");
	expect(text).toContain("50+ in queue · Checked 2 h ago");
	expect(text).toMatch(/Prowlarr Indexers · Media NAS · Checked 2 h ago/);
});
