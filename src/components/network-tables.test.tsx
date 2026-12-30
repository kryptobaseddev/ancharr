import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import {
	drivers,
	type Provider,
	type Reading,
	type ReadingItem,
} from "#/lib/adapters/providers";
import { canAccessPage } from "./hub-navigation";
import {
	appPages,
	ConnectedServices,
	PrivateRoutes,
	privateRoutes,
} from "./network-tables";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const now = Date.now();
const connection = (
	driver: Provider["driver"],
	name: string,
	ip: string,
	reading?: Partial<Reading>,
): Provider => ({
	id: name,
	driver,
	name,
	baseUrl: `http://${ip}:81`,
	updatedAt: new Date(now).toISOString(),
	...(reading && {
		reading: {
			ok: true,
			checkedAt: new Date(now - 2 * 3_600_000).toISOString(),
			detail: "",
			items: [],
			...reading,
		},
	}),
});
const route = (
	id: string,
	name: string,
	rest: Partial<ReadingItem> = {},
): ReadingItem => ({ id, name, kind: "route", status: "online", ...rest });
const record = (name: string, detail: string): ReadingItem => ({
	id: `host:${name}`,
	name,
	kind: "dns",
	status: "local",
	detail,
});
const hosts = [
	{ id: "nas", name: "Media NAS", role: "nas", ip: "192.168.1.42" },
	{ id: "gate", name: "Gateway", role: "proxy", ip: "192.168.1.10" },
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
const shared = { hosts, services, now };
const words = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
const routesText = (providers: Provider[], rest = {}) =>
	words(
		renderToStaticMarkup(
			<PrivateRoutes
				{...shared}
				model={model(providers, rest)}
				inspect={vi.fn()}
			/>,
		),
	);

const npm = connection("npm", "Proxy", "192.168.1.10", {
	items: [
		route("1", "tv.home.example", {
			detail: "http://192.168.1.42:8989",
			labels: { tls: "on", accessListId: "3", accessList: "Home only" },
		}),
		route("2", "nas.home.example", {
			detail: "https://192.168.1.42:9443",
			labels: { tls: "off" },
		}),
		route("3", "old.home.example", {
			detail: "http://192.168.1.42:1",
			status: "disabled",
			labels: { tls: "on" },
		}),
	],
});
const caddy = connection("caddy", "Edge", "192.168.1.11", {
	items: [route("0", "srv0 route 1", { status: "configured", detail: ":443" })],
});
const dns = connection("pihole", "Resolver", "192.168.1.2", {
	items: [
		record("tv.home.example", "192.168.1.10"),
		record("nas.home.example", "192.168.1.42"),
	],
});

it("lists each route with what the proxy reported, and never more", () => {
	const text = routesText([npm, caddy, dns]);
	expect(text).toContain("4 routes");
	expect(text).toContain("Oldest check 2 h ago");
	expect(text).toMatch(
		/tv\.home\.example.*Series app · DNS: 192\.168\.1\.10 192\.168\.1\.42:8989 HTTPS on Home only/,
	);
	expect(text).toMatch(
		/nas\.home\.example.*Media NAS.*No HTTPS No access list/,
	);
	expect(text).toContain(
		"nas.home.example points to 192.168.1.42. Ancharr reaches this proxy at 192.168.1.10.",
	);
	expect(text).toMatch(/old\.home\.example.*Turned off/);
	expect(text).toMatch(/srv0 route 1.*Not reported Not reported Not reported/);
	expect(text).not.toMatch(/Verified|LAN only/i);
});

it("claims nothing the saved readings do not support", () => {
	const at = (name: string, detail: string, labels = {}, id = name) =>
		connection("npm", "Proxy", "192.168.1.10", {
			items: [route(id, name, { detail, labels })],
		});
	const rows = (
		providers: Provider[],
		more: Partial<(typeof services)[number] & { domain: string }>[] = [],
	) =>
		privateRoutes(providers, {
			hosts,
			services: [...services, ...more.map((s) => ({ ...services[0], ...s }))],
		});
	// The proxy says where the route goes, so a service that only shares the name is not it.
	const old = { id: "old", name: "Old app", ip: "192.168.1.77" };
	const named = [{ ...old, domain: "app.home.example" }];
	expect(
		rows([at("app.home.example", "http://192.168.1.42:9999")], named)[0].target,
	).toBe("Media NAS");
	expect(
		rows([at("app.home.example", "http://172.17.0.1:9999")], named)[0].target,
	).toBe("Old app");
	expect(
		rows([at("x.home.example", "http://192.168.1.42/app:80")])[0].upstream,
	).toBe("http://192.168.1.42/app:80");

	// One right DNS server never hides a wrong one, and any saved record counts as one.
	const npmTv = at("tv.home.example", "http://192.168.1.42:8989");
	const resolver = (name: string, detail: string) =>
		connection("technitium", name, "192.168.1.3", {
			items: [record("tv.home.example", detail)],
		});
	const both = rows([
		npmTv,
		resolver("First", "192.168.1.10"),
		resolver("Second", "192.168.1.99"),
	])[0];
	expect(both.wrong).toBe(
		"tv.home.example points to 192.168.1.99 in Second. Ancharr reaches this proxy at 192.168.1.10.",
	);
	expect(rows([npmTv, resolver("First", "AAAA fd00::1")])[0].dns).toBe(
		"tv.home.example is saved in First as AAAA fd00::1",
	);
	expect(
		rows([npmTv, connection("pihole", "Empty", "192.168.1.2", {})])[0].dns,
	).toBe("tv.home.example has no record in the saved DNS readings");
	const passedThrough = connection("adguard", "AdGuard", "192.168.1.2", {
		items: [
			{
				...record("*.home.example", "192.168.1.99"),
				id: "rewrite:*.home.example:192.168.1.99",
				labels: { type: "A" },
			},
			{
				...record("tv.home.example", "Pass through to upstream"),
				id: "rewrite:tv.home.example:CNAME-exception",
				status: "exception",
				labels: { type: "CNAME", exception: "true" },
			},
		],
	});
	expect(rows([npmTv, passedThrough])[0].dns).toBe(
		"tv.home.example has no record in the saved DNS readings",
	);
	const exactRecords = connection("adguard", "AdGuard", "192.168.1.2", {
		items: [
			{
				...record("*.home.example", "Pass through to upstream"),
				id: "rewrite:*.home.example:CNAME-exception",
				status: "exception",
				labels: { type: "CNAME", exception: "true" },
			},
			{
				...record("tv.home.example", "192.168.1.10"),
				id: "rewrite:tv.home.example:192.168.1.10",
				labels: { type: "A" },
			},
			{
				...record("v6.home.example", "AAAA fd00::1"),
				id: "rewrite:v6.home.example:fd00::1",
				labels: { type: "AAAA" },
			},
			{
				...record("alias.home.example", "CNAME nowhere.home.example"),
				id: "rewrite:alias.home.example:nowhere.home.example",
				labels: { type: "CNAME" },
			},
		],
	});
	// v1.0.3 gives CNAME rewrites priority, so this exact A is saved but is not the active answer.
	const precedence = rows([npmTv, exactRecords])[0];
	expect(precedence.dns).toBe(
		"tv.home.example is saved in AdGuard as 192.168.1.10",
	);
	expect(precedence.dnsLine).toBeUndefined();
	const npmV6 = at("v6.home.example", "http://192.168.1.42:8989");
	expect(rows([npmV6, exactRecords])[0].dns).toBe(
		"v6.home.example is saved in AdGuard as AAAA fd00::1",
	);
	const npmAlias = at("alias.home.example", "http://192.168.1.42:8989");
	expect(rows([npmAlias, exactRecords])[0].dns).toBe(
		"alias.home.example is saved in AdGuard as CNAME nowhere.home.example",
	);
	const emptyRecords = connection("adguard", "AdGuard", "192.168.1.2", {
		items: [
			{
				...record("empty.home.example", "Preserve upstream AAAA records"),
				status: "exception",
				labels: { type: "AAAA", exception: "true" },
			},
		],
	});
	const emptyAnswer = rows([
		at("empty.home.example", "http://192.168.1.42:8989"),
		emptyRecords,
	])[0];
	expect(emptyAnswer.dns).toBe(
		"empty.home.example has an empty A answer in AdGuard",
	);
	expect(emptyAnswer.dnsLine).toBeUndefined();

	// Caddy on another port may well serve HTTPS.
	const edge = (listen: string) =>
		rows([
			connection("caddy", "Edge", "192.168.1.11", {
				items: [
					route("0", "a.home.example", {
						detail: listen,
						labels: { tls: "off" },
					}),
				],
			}),
		])[0].certificate;
	expect([edge(":8443"), edge(":80"), edge(":80, :8443")]).toEqual([
		"Not reported",
		"No HTTPS",
		"Not reported",
	]);

	// An app saved by its proxied name runs behind the proxy, not on it.
	const byName = (name: string) => ({
		...connection("sonarr", "Sonarr", "192.168.1.10", {}),
		baseUrl: `https://${name}`,
		address: "192.168.1.10",
	});
	const source = (app: Provider, proxies = [npmTv]) =>
		words(
			renderToStaticMarkup(
				<ConnectedServices
					{...shared}
					model={model([app, ...proxies])}
					open={vi.fn()}
				/>,
			),
		);
	expect(source(byName("tv.home.example"))).toContain("Series · Media NAS");
	expect(source(byName("tv.home.example"), [])).toContain(
		"Series · Device not known",
	);
	const wild = {
		...npmTv,
		reading: {
			...(npmTv.reading as Reading),
			items: [
				route("0", "*.home.example", { detail: "http://192.168.1.10:1" }),
				...(npmTv.reading?.items ?? []),
			],
		},
	};
	expect(source(byName("tv.home.example"), [wild])).toContain(
		"Series · Media NAS",
	);
	expect(source(byName("other.home.example"))).toContain(
		"Series · Device not known",
	);
});

it("gives the whole answer when a route is opened", () => {
	const inspect = vi.fn();
	let tree: ReturnType<typeof create> | undefined;
	act(() => {
		tree = create(
			<PrivateRoutes {...shared} model={model([npm, dns])} inspect={inspect} />,
		);
	});
	act(() => tree?.root.findAllByType("button")[0].props.onClick());
	const [name, fields] = inspect.mock.calls[0];
	expect(name).toBe("tv.home.example");
	expect(Object.fromEntries(fields)).toMatchObject({
		Proxy: "Proxy",
		"Leads to": "Series app",
		Access: "Home only",
		"Private DNS": "tv.home.example points to 192.168.1.10",
	});
	act(() => tree?.unmount());
});

it("tells empty, disconnected, unchecked, failed and old readings apart", () => {
	expect(routesText([])).toContain(
		"Connect NGINX Proxy Manager, Caddy or Traefik",
	);
	expect(routesText([], { isAdmin: false })).toContain(
		"No reverse proxy is connected yet.",
	);
	expect(
		routesText([connection("npm", "Proxy", "192.168.1.10", {})]),
	).toContain("No routes in the last check.");
	expect(routesText([connection("npm", "Proxy", "192.168.1.10")])).toMatch(
		/unknown until.*Proxy: Not checked yet/,
	);
	expect(
		routesText([connection("npm", "Proxy", "192.168.1.10", { ok: false })]),
	).toMatch(/unknown until.*Proxy: Last check failed/);
	const old = { ...npm.reading, checkedAt: "2026-01-01T00:00:00Z" };
	expect(routesText([{ ...npm, reading: old as Reading }])).toMatch(
		/tv\.home\.example.*Proxy: Reading is out of date/,
	);
	expect(
		routesText([npm], { failed: true, notice: "Readings unavailable." }),
	).toMatch(/Readings unavailable\.$/);
});

it("shows saved media metadata with its check age and omits unreported values", () => {
	const metadata = (id: string, name: string, status: string): ReadingItem => ({
		id,
		name,
		kind: "library",
		status,
	});
	const apps = [
		connection("plex", "Films", "192.168.1.42", {
			items: [metadata("plex:library:1", "Movies", "31")],
		}),
		connection("prowlarr", "Indexers", "192.168.1.42", {
			items: [metadata("prowlarr:indexers:enabled", "Indexers", "2 enabled")],
		}),
		connection("bazarr", "Subtitles", "192.168.1.42", {
			checkedAt: "2026-01-01T00:00:00Z",
			items: [metadata("bazarr:wanted:movies", "Movie subtitles", "7 missing")],
		}),
	];
	const text = words(
		renderToStaticMarkup(
			<ConnectedServices {...shared} model={model(apps)} open={vi.fn()} />,
		),
	);
	// Library totals have their own card on Media.
	expect(text).not.toContain("Movies: 31");
	expect(text).toMatch(/Indexers: 2 enabled.*Checked 2 h ago/);
	expect(text).toMatch(/Movie subtitles: 7 missing.*Reading is out of date/);
	const missing = words(
		renderToStaticMarkup(
			<ConnectedServices
				{...shared}
				model={model([connection("prowlarr", "Search", "192.168.1.42", {})])}
				open={vi.fn()}
			/>,
		),
	);
	expect(missing).not.toContain("Indexers:");
	const failed = words(
		renderToStaticMarkup(
			<ConnectedServices
				{...shared}
				model={model([
					connection("prowlarr", "Failed search", "192.168.1.42", {
						ok: false,
						items: [
							metadata("prowlarr:indexers:enabled", "Indexers", "99 enabled"),
						],
					}),
				])}
				open={vi.fn()}
			/>,
		),
	);
	expect(failed).not.toContain("99 enabled");
});

it("opens the page that shows each connected app", () => {
	const open = vi.fn();
	let tree: ReturnType<typeof create> | undefined;
	const apps = [
		npm,
		connection("plex", "Plex", "192.168.1.42", { ok: false }),
		connection("sonarr", "Sonarr", "192.168.1.99"),
	];
	const table = (providers: Provider[], rest = {}) => (
		<ConnectedServices {...shared} model={model(providers, rest)} open={open} />
	);
	act(() => {
		tree = create(table(apps));
	});
	for (const provider of apps) {
		const button = tree?.root.findByProps({
			"data-service-action": provider.id,
		});
		act(() => button?.props.onClick());
	}
	expect(open.mock.calls).toEqual([["network"], ["media"], ["downloads"]]);
	open.mockClear();
	for (const provider of apps) {
		const row = tree?.root.findByProps({
			"data-service-row-open": provider.id,
		});
		act(() => row?.props.onClick());
	}
	expect(open.mock.calls).toEqual([["network"], ["media"], ["downloads"]]);
	act(() => tree?.unmount());
	const text = words(renderToStaticMarkup(table(apps)));
	expect(text).toContain("3 items");
	expect(text).toMatch(/Proxy HTTPS routes · Gateway · Checked 2 h ago/);
	expect(text).toMatch(/Plex Playback · Media NAS · Last check failed/);
	expect(text).toMatch(/Sonarr Series · Device not known · Not checked yet/);
	expect(words(renderToStaticMarkup(table([])))).toContain("Connect an app");
	expect(words(renderToStaticMarkup(table([], { isAdmin: false })))).toContain(
		"No app is connected yet.",
	);
	// Members see this table too, so no row may lead to a page they cannot open.
	for (const driver of drivers)
		expect(
			canAccessPage(appPages[driver].page, {
				sample: false,
				signedIn: true,
				isAdmin: false,
			}),
		).toBe(true);
});

it("uses the handoff row density while retaining responsive details and actions", () => {
	let tree: ReturnType<typeof create> | undefined;
	act(() => {
		tree = create(
			<PrivateRoutes {...shared} model={model([npm])} inspect={vi.fn()} />,
		);
	});
	const routeRow = tree?.root.findByProps({ "data-route-row": "Proxy:1" });
	expect(routeRow?.props.className).toContain("min-h-[66px]");
	const routeButton = routeRow?.findByType("button");
	expect(routeButton?.props.className).toContain("@max-[860px]:col-span-2");
	expect(routeButton?.props.type).toBe("button");
	act(() => tree?.unmount());

	act(() => {
		tree = create(
			<ConnectedServices {...shared} model={model([npm])} open={vi.fn()} />,
		);
	});
	const serviceRow = tree?.root.findByProps({ "data-service-row": "Proxy" });
	expect(serviceRow?.props.className).toContain("min-h-[66px]");
	expect(serviceRow?.props.className).toContain("@min-[860px]:min-h-[72px]");
	const open = serviceRow?.findByProps({
		"data-service-row-open": "Proxy",
	});
	expect(open?.props.type).toBe("button");
	expect(open?.props.className).toContain("hub-row");
	expect(open?.props["aria-label"]).toBe("View network for Proxy");
	const action = serviceRow?.findByProps({
		"data-service-action": "Proxy",
	});
	expect(action?.props.type).toBe("button");
	expect(action?.props.className).toContain("@max-[860px]:size-11");
	expect(action?.findByType("svg").props.className).toContain(
		"@min-[860px]:hidden",
	);
	act(() => tree?.unmount());
});

it("shows Traefik routes with AdGuard Home DNS resolution and Beszel in ConnectedServices", () => {
	const traefik = connection("traefik", "Edge Traefik", "192.168.1.10", {
		items: [
			route("route:tv@docker", "tv.home.example", {
				detail: "http://192.168.1.42:8989",
				labels: { tls: "on", upstream: "http://192.168.1.42:8989" },
			}),
		],
	});
	const adguard = connection("adguard", "AdGuard", "192.168.1.2", {
		items: [
			{ ...record("tv.home.example", "192.168.1.10"), labels: { type: "A" } },
		],
	});
	const beszel = connection("beszel", "Beszel", "192.168.1.42", {
		items: [
			{
				id: "system:s1",
				name: "Media NAS",
				kind: "device",
				status: "online",
				detail: "192.168.1.42 · CPU 14%",
			},
		],
	});
	const rows = privateRoutes([traefik, adguard], { hosts, services });
	expect(rows).toMatchObject([
		{
			name: "tv.home.example",
			upstream: "192.168.1.42:8989",
			certificate: "HTTPS on",
			target: "Series app",
			dnsLine: "DNS: 192.168.1.10",
		},
	]);
	const connectedText = words(
		renderToStaticMarkup(
			<ConnectedServices
				{...shared}
				model={model([traefik, adguard, beszel])}
				open={vi.fn()}
			/>,
		),
	);
	expect(connectedText).toContain("Edge Traefik HTTPS routes");
	expect(connectedText).toContain("AdGuard Private DNS");
	expect(connectedText).toContain("Beszel Host metrics");
});
