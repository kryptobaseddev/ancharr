import { dockerDaemonPorts } from "#/lib/adapters/named-origin";
import {
	type Driver,
	driverLabels,
	type Provider,
} from "#/lib/adapters/providers";
import { isIpv4, parseRange } from "#/lib/discovery/scope";
import { connectionAddress, nameCovers } from "#/lib/discovery/seeds";
import { untrusted } from "#/lib/discovery/text";
import type { ServiceId } from "#/lib/discovery/types";
import { isBehindProxy } from "#/lib/kb/named-service";
import { isPrivateIpv4, zonePattern } from "#/lib/kb/network-address";
import { isNasRole } from "#/lib/match-providers";
import { assessTopology } from "./assess";
import type {
	FixPlan,
	FixProposal,
	LinkProposal,
	TopologyEvidence,
	TopologyInput,
	TopologySnapshot,
} from "./types";
import {
	buildView,
	type Host,
	observationEvidence,
	type ProxyRoute,
	readingEvidence,
	recordEvidence,
	urlHost,
	type View,
} from "./view";

type Service = TopologySnapshot["services"][number];
type HostLinkInput = Extract<LinkProposal, { kind: "host-link" }>["input"];

/** Links the evidence supports and the knowledge base does not hold yet. Nothing is written. */
export function proposeLinks(input: TopologyInput): LinkProposal[] {
	const view = buildView(input);
	const out = new Map<string, LinkProposal>();
	const known = new Set(
		input.snapshot.links.map(
			(l) => `${l.fromHostId}>${l.toHostId}:${l.linkType}`,
		),
	);
	const link = (
		from: Host | undefined,
		to: Host | undefined,
		type: HostLinkInput["type"],
		label: string,
		confidence: number,
		evidence: TopologyEvidence[],
	) => {
		if (!from || !to || from.id === to.id) return;
		const key = `${from.id}>${to.id}:${type}`;
		if (known.has(key) || out.has(key)) return;
		out.set(key, {
			kind: "host-link",
			input: { fromHostId: from.id, toHostId: to.id, type, label },
			basis: "inferred",
			confidence,
			evidence,
		});
	};

	for (const route of view.routes) {
		const proxy = route.proxyIps.map(view.hostAt).find(Boolean);
		for (const { ip, port } of route.endpoints) {
			const open = view.observed(ip, "port-open", port);
			link(proxy, view.hostAt(ip), "proxy", "Reverse proxy", open ? 0.9 : 0.7, [
				route.evidence,
				...(open
					? [observationEvidence(open, "The service port is open")]
					: []),
			]);
		}
	}
	// A DNS server whose records send names to a proxy.
	const proxyIps = new Set(view.routes.flatMap((r) => r.proxyIps));
	for (const record of view.records)
		if (record.address && proxyIps.has(record.address))
			link(
				view.hostAt(connectionAddress(record.connection) ?? ""),
				view.hostAt(record.address),
				"dns",
				"DNS names point to this proxy",
				0.8,
				[record.evidence],
			);
	// A recorded host that is a tailnet device and carries the home network, to the gateway.
	const gateway = view.hostAt(input.snapshot.network?.gatewayIp ?? "");
	const lan = parseRange(input.snapshot.network?.subnet ?? "");
	const coversLan = (routes: string) =>
		routes.split(",").some((cidr) => {
			const range = parseRange(cidr);
			return lan && range && range.start <= lan.start && range.end >= lan.end;
		});
	for (const { connection, item } of view.items("tailscale", "device"))
		if (coversLan(item.labels?.routes ?? ""))
			link(
				tailnetHost(view, item)?.host,
				gateway,
				"vpn",
				"Tailscale subnet route",
				0.7,
				[readingEvidence(connection, item, "Tailscale subnet route")],
			);

	const orphans = input.snapshot.services.flatMap((s): LinkProposal[] => {
		// The device at that address is the proxy's, not the one it runs on.
		const host = s.hostId || isBehindProxy(s) ? undefined : view.hostAt(s.ip);
		return host
			? [
					{
						kind: "service-host",
						serviceId: s.id,
						hostId: host.id,
						basis: "recorded",
						confidence: 0.95,
						evidence: [
							recordEvidence(`service:${s.id}`, "Recorded address"),
							recordEvidence(`host:${host.id}`, "The same address"),
						],
					},
				]
			: [];
	});
	return [...out.values(), ...orphans];
}

const slug = (value: string) =>
	value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");

/** The recorded host behind a tailnet device: by its recorded tailnet address, else by name. */
function tailnetHost(
	view: View,
	item: { name: string; detail?: string },
): { host: Host; exact: boolean } | null {
	const address = (item.detail ?? "").split(" · ")[0];
	const byAddress = address ? view.hostAt(address) : undefined;
	if (byAddress) return { host: byAddress, exact: true };
	const name = slug(item.name);
	const named = view.hosts.filter(
		(h) => name !== "" && (slug(h.id) === name || slug(h.name) === name),
	);
	return named.length === 1 ? { host: named[0], exact: false } : null;
}

const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const recordId = /^[\w.-]{1,128}$/;

/** Things whose web page controls the network, a host or its data. */
const sensitive: ReadonlySet<ServiceId> = new Set([
	"docker",
	"portainer",
	"npm",
	"caddy",
	"traefik",
	"technitium",
	"pihole",
	"adguard",
	"opnsense",
	"unifi",
	"proxmox",
	"synology",
	"ugreen",
	"truenas",
	"unraid",
	"home-assistant",
]);
/**
 * The only services a route is proposed for: media and download apps. The route is private and the
 * owner approves it with an access list, because some of them can run programs on their host.
 */
const ordinaryApps: ReadonlySet<ServiceId> = new Set([
	"plex",
	"jellyfin",
	"emby",
	"immich",
	"tautulli",
	"radarr",
	"sonarr",
	"lidarr",
	"bazarr",
	"prowlarr",
	"overseerr",
	"jellyseerr",
	"sabnzbd",
	"nzbget",
	"qbittorrent",
	"transmission",
]);
const programRunners: ReadonlySet<string> = new Set([
	"radarr",
	"sonarr",
	"lidarr",
	"bazarr",
	"prowlarr",
	"sabnzbd",
	"nzbget",
	"qbittorrent",
] satisfies ServiceId[]);
/** The line to show with a route to an app that can run programs, or undefined for others. */
export function routeNote(service: string | null): string | undefined {
	return service && programRunners.has(service)
		? "This app can run programs on its host. Use an access list."
		: undefined;
}
const sensitiveName =
	/docker|portainer|podman|socket.?proxy|nginx.?proxy|\bnpm\b|caddy|traefik|haproxy|technitium|pi-?hole|adguard|unbound|\bdns\b|opnsense|pfsense|openwrt|unifi|router|gateway|firewall|proxmox|\bpve\b|esxi|hypervisor|synology|\bdsm\b|ugreen|\bugos\b|truenas|unraid|openmediavault|\bnas\b|idrac|\bilo\b|ipmi|cockpit|webmin|\bswitch\b|home.?assistant/i;
/** Default admin ports of the same products. */
const sensitivePorts: ReadonlySet<number> = new Set([
	...dockerDaemonPorts,
	81,
	2019,
	5380,
	8006,
]);
const controlRole =
	/\b(?:nas|storage|router|gateway|firewall|hypervisor|proxy|dns)\b/i;

const reasons = {
	control:
		"Kept private on purpose: it controls the network, a host or its data. Open it by its address.",
	unknown:
		"Not proposed, because Ancharr cannot tell what this service controls. You can add it yourself in Private routes.",
	address: "Not reachable as recorded",
};

/**
 * Why no route is proposed for a service, or null when the scan proved that an ordinary app
 * answers at its address. A name in the inventory proves nothing.
 */
function notProposed(view: View, service: Service): string | null {
	const { ip, port } = service;
	const saved = view.input.connections.some(
		(c) =>
			sensitive.has(c.driver) &&
			connectionAddress(c) === ip &&
			urlHost(c.baseUrl)?.port === port,
	);
	const seen = view.candidates.filter(
		(c) => c.ip === ip && c.port === port && !c.hostHeader,
	);
	const host = view.hosts.find((h) => h.id === service.hostId);
	const admin = urlHost(host?.adminUrl ?? "");
	const adminPage =
		controlRole.test(host?.role ?? "") &&
		admin?.port === port &&
		admin.host === ip;
	if (
		saved ||
		adminPage ||
		seen.some((c) =>
			[c.service, ...(c.possible ?? [])].some((s) => s && sensitive.has(s)),
		) ||
		ip === view.input.snapshot.network?.gatewayIp ||
		sensitivePorts.has(port)
	)
		return reasons.control;
	// Only a proven match sets service; a weak one is listed as possible.
	if (
		seen.length > 0 &&
		seen.every((c) => c.service && ordinaryApps.has(c.service))
	)
		return null;
	const words = [
		service.id,
		service.name,
		service.category,
		service.containerName,
	].join(" ");
	return sensitiveName.test(words) ? reasons.control : reasons.unknown;
}

/**
 * The one rule for whether setup may propose a name or proxy route: null when it may, otherwise
 * the reason to show the owner. Everything that proposes a route asks this, so the scan's proof
 * is needed everywhere. A host is always refused, because its page is an admin page.
 */
export function routeRefusal(
	input: TopologyInput,
	target: { type: "host" | "service"; id: string },
): string | null {
	const service = input.snapshot.services.find((s) => s.id === target.id);
	if (target.type === "host") return reasons.control;
	if (!service) return reasons.unknown;
	const view = buildView(input);
	return routable(view, service) ? notProposed(view, service) : reasons.address;
}

type Protection = {
	ids: { certificateId: number; accessListId: number };
	shown: NonNullable<FixProposal["protection"]>;
};

/** What a route is protected with, or null unless both parts exist and the list has a name. */
function protectionOf(route: ProxyRoute): Protection | null {
	const { certificateId, accessListId, accessList } = route.item.labels ?? {};
	if (!certificateId || !accessListId || !accessList) return null;
	return {
		ids: {
			certificateId: Number(certificateId),
			accessListId: Number(accessListId),
		},
		shown: {
			accessList: untrusted(accessList, 120),
			certificateUsedBy: untrusted(route.names[0] ?? "", 200),
		},
	};
}

/** The certificate and access list of this zone's private routes, only if all of them agree. */
function agreedProtection(
	view: View,
	connectionId: string,
	zone: string,
): Protection | null {
	const existing = view.routes
		.filter(
			({ connection, names, upstream }) =>
				connection.id === connectionId &&
				(!upstream || !isIpv4(upstream.host) || isPrivateIpv4(upstream.host)) &&
				names.some((n) => n.endsWith(`.${zone}`)),
		)
		.map(protectionOf);
	const [first] = existing;
	const agree = existing.every(
		(p) =>
			p?.ids.certificateId === first?.ids.certificateId &&
			p?.ids.accessListId === first?.ids.accessListId,
	);
	return first && agree ? first : null;
}

/** The existing actions open a connection by its address, never by a name. */
const savedByName = (connection: Provider) =>
	connection.address !== undefined &&
	urlHost(connection.baseUrl)?.host !== connection.address;
const nameReason = (connection: Provider) =>
	`The ${driverLabels[connection.driver as Driver]} connection is saved by name, which Private routes cannot use yet.`;

function privateRoutes(view: View): FixPlan {
	const plan: FixPlan = { items: [], unavailable: [], keptPrivate: [] };
	const { snapshot, connections } = view.input;
	const zone = (snapshot.network?.domain ?? "").toLowerCase();
	const reachable = snapshot.services.filter((s) => routable(view, s));
	const wanted: Service[] = [];
	for (const service of reachable) {
		const reason = notProposed(view, service);
		if (reason)
			plan.keptPrivate.push({ target: `service:${service.id}`, reason });
		else wanted.push(service);
	}
	if (wanted.length === 0) return plan;
	const missing = (target: string, reason: string) => {
		plan.unavailable.push({ target, reason });
		return plan;
	};
	if (!zonePattern.test(zone))
		return missing("dns", "No private DNS zone is recorded.");
	const servers = view
		.items("technitium", "dns")
		.filter(
			({ item }) =>
				item.id.startsWith("zone:") &&
				item.name.toLowerCase() === zone &&
				item.status === "active",
		);
	if (servers.length !== 1)
		return missing(
			"dns",
			servers.length === 0
				? "No connected Technitium server holds the recorded zone."
				: "More than one connected Technitium server holds the recorded zone.",
		);
	if (savedByName(servers[0].connection))
		return missing("dns", nameReason(servers[0].connection));
	const dnsProviderId = servers[0].connection.id;
	const zoneRead = servers[0].item.labels?.records === "read";
	const ingress = snapshot.network?.wildcardTarget ?? "";
	const proxies = connections.filter((c) => c.driver === "npm");
	const proxy = proxies.find((c) => connectionAddress(c) === ingress);

	const taken = new Set(
		snapshot.services.flatMap((s) =>
			s.domain ? [s.domain.toLowerCase()] : [],
		),
	);
	for (const service of wanted) {
		const target = `service:${service.id}`;
		const recorded = service.domain?.toLowerCase();
		const fqdn = recorded ?? `${slug(service.name)}.${zone}`;
		const label = fqdn.endsWith(`.${zone}`)
			? fqdn.slice(0, -zone.length - 1)
			: "";
		if (!labelPattern.test(label)) {
			// A recorded name in another zone is not Ancharr's to add here.
			if (!recorded) missing(target, "Its name does not make a DNS name.");
			continue;
		}
		const route = view.routes.find((r) =>
			r.names.some((n) => nameCovers(n, fqdn)),
		);
		const here = route?.endpoints.some(
			(e) => e.ip === service.ip && e.port === service.port,
		);
		const resolved = view.resolve(fqdn)?.addresses.length;
		if (resolved && (route || recorded)) continue;
		if (resolved || (route && !here) || (!recorded && taken.has(fqdn))) {
			missing(target, "The name it would get is already used.");
			continue;
		}
		// The action accepts an existing route only when it serves exactly this name.
		if (route && route.item.name.toLowerCase() !== fqdn) {
			missing(
				target,
				"A proxy route that serves several names already covers it. Add its DNS record in Technitium.",
			);
			continue;
		}
		let via: Protection | null = null;
		if (proxies.length > 0) {
			if (!proxy) {
				missing(
					target,
					"The recorded ingress address is not the connected proxy's address.",
				);
				continue;
			}
			if (savedByName(proxy)) {
				missing(target, nameReason(proxy));
				continue;
			}
			via = route
				? protectionOf(route)
				: agreedProtection(view, proxy.id, zone);
			// A name that skips the proxy now could not be moved behind it later.
			if (!via) {
				missing(
					target,
					"The existing private routes do not all use one named access list and one certificate, so Ancharr cannot pick them. Choose them in Private routes.",
				);
				continue;
			}
		}
		taken.add(fqdn);
		const upstream = `${service.ip}:${service.port}`;
		const note = routeNote(
			view.candidates.find(
				(c) => c.ip === service.ip && c.port === service.port && !c.hostHeader,
			)?.service ?? null,
		);
		plan.items.push({
			action: "provision_private_route",
			input: {
				targetType: "service",
				targetId: service.id,
				label,
				dnsProviderId,
				...(proxy && via && { proxy: { providerId: proxy.id, ...via.ids } }),
			},
			before: [
				zoneRead
					? `DNS: no record for ${fqdn}`
					: `DNS: the preview checks whether ${fqdn} exists`,
				...(proxy
					? [
							route
								? `Proxy: ${fqdn} already forwards to ${upstream}`
								: `Proxy: no route for ${fqdn}`,
						]
					: []),
			],
			after: [
				`DNS: ${fqdn} points to ${proxy ? ingress : service.ip}`,
				...(proxy
					? [
							route
								? "Proxy: unchanged"
								: `Proxy: ${fqdn} forwards to ${upstream} with the certificate and access list shown`,
						]
					: []),
			],
			...(via && { protection: via.shown }),
			...(note && { note }),
			because: [],
			basis: "inferred",
		});
	}
	return plan;
}

/** A service the private route action accepts: on its recorded host, private, with a web URL. */
function routable(view: View, service: Service): boolean {
	const host = view.hosts.find((h) => h.id === service.hostId);
	if (!host || !isPrivateIpv4(service.ip) || !recordId.test(service.id))
		return false;
	if (service.ip !== host.ip && !host.aliasIps.includes(service.ip))
		return false;
	return /^https?:\/\//i.test(service.url) && urlHost(service.url) !== null;
}

function nasTags(view: View): FixPlan {
	const plan: FixPlan = { items: [], unavailable: [], keptPrivate: [] };
	const devices = view.items("tailscale", "device").flatMap((d) => {
		const match = tailnetHost(view, d.item);
		return match ? [{ ...d, ...match }] : [];
	});
	for (const host of view.hosts.filter((h) => isNasRole(h.role))) {
		const matches = devices.filter((d) => d.host.id === host.id);
		const exact = matches.filter((d) => d.exact);
		const found = exact.length > 0 ? exact : matches;
		if (found.length === 0) continue;
		const target = `host:${host.id}`;
		const { connection, item, exact: byAddress } = found[0];
		const nodeId = /^node:([A-Za-z0-9]{1,64})$/.exec(item.id)?.[1];
		if (found.length > 1 || !nodeId) {
			plan.unavailable.push({
				target,
				reason:
					found.length > 1
						? "More than one Tailscale device could be this host."
						: "Its Tailscale device id could not be read.",
			});
			continue;
		}
		// Ancharr never replaces tags.
		if (item.labels?.tags) continue;
		if (
			item.labels?.external ||
			item.status === "awaiting approval" ||
			item.status === "key expired"
		) {
			plan.unavailable.push({
				target,
				reason: "Its Tailscale device is shared, unapproved or expired.",
			});
			continue;
		}
		plan.items.push({
			action: "tag_tailscale_nas",
			input: { providerId: connection.id, hostId: host.id, nodeId },
			before: [`Tailscale: the device of host ${host.id} has no tags`],
			after: [`Tailscale: the device of host ${host.id} has only tag:nas`],
			because: [],
			basis: byAddress ? "observed" : "inferred",
		});
	}
	return plan;
}

/**
 * Every change to another system worth making, as one plan with its before and after. Each item
 * is the preview input of an existing action; running it stays with that action and the owner.
 */
export function proposeFixes(
	input: TopologyInput,
	options: { tailscaleTagging: boolean },
): FixPlan {
	const view = buildView(input);
	const conclusions = assessTopology(input);
	const parts = [
		privateRoutes(view),
		...(options.tailscaleTagging ? [nasTags(view)] : []),
	];
	const because = (fix: FixProposal): string[] => {
		if (fix.action !== "provision_private_route") return [];
		const { targetId } = fix.input;
		const service = input.snapshot.services.find((s) => s.id === targetId);
		const name = `${fix.input.label}.${input.snapshot.network?.domain ?? ""}`;
		return conclusions
			.filter((c) => c.topic === "route")
			.filter(
				(c) =>
					c.subject.serviceId === service?.id ||
					c.names.some((n) => n.text === name.toLowerCase()),
			)
			.map((c) => c.id);
	};
	return {
		items: parts
			.flatMap((p) => p.items)
			.map((fix) => ({ ...fix, because: because(fix) })),
		unavailable: parts.flatMap((p) => p.unavailable),
		keptPrivate: parts.flatMap((p) => p.keptPrivate),
	};
}
