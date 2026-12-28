import { dockerDaemonPorts } from "#/lib/adapters/named-origin";
import {
	type Driver,
	driverLabels,
	type Provider,
} from "#/lib/adapters/providers";
import { ipToInt, isIpv4, parseRange } from "#/lib/discovery/scope";
import { connectionAddress, nameCovers } from "#/lib/discovery/seeds";
import { untrusted } from "#/lib/discovery/text";
import type { ServiceId, UntrustedText } from "#/lib/discovery/types";
import { isBehindProxy } from "#/lib/kb/named-service";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import {
	certificateWarnDays,
	defaultRoutineOptions,
} from "#/lib/routines/catalog";
import type {
	Conclusion,
	Topic,
	TopologyEvidence,
	TopologyInput,
} from "./types";
import {
	buildView,
	observationEvidence,
	type ProxyRoute,
	readingEvidence,
	recordEvidence,
	urlHost,
	type View,
} from "./view";

type Draft = Omit<Conclusion, "id" | "topic" | "names" | "evidence"> & {
	/** What makes this finding the same one next time: ids, addresses, valid host names. */
	key: string;
	names?: string[];
	evidence: (TopologyEvidence | undefined)[];
};

function conclude(topic: Topic, draft: Draft): Conclusion {
	const { key, names = [], evidence, basis, ...rest } = draft;
	const proof = evidence.filter((e) => e !== undefined).slice(0, 8);
	return {
		id: `${topic}:${draft.code}:${key.replace(/[^\w.:/*-]+/g, "_").slice(0, 200)}`,
		topic,
		...rest,
		// Only a reading or a scan can make something observed.
		basis:
			basis === "observed" && proof.every((e) => e.source === "knowledge")
				? "inferred"
				: basis,
		names: names.map((name): UntrustedText => untrusted(name, 200)),
		evidence: proof,
	};
}

const cgnat = [ipToInt("100.64.0.0"), ipToInt("100.127.255.255")];
const isTailnet = (ip: string) =>
	isIpv4(ip) && ipToInt(ip) >= cgnat[0] && ipToInt(ip) <= cgnat[1];
const isLocal = (ip: string) => isPrivateIpv4(ip) || isTailnet(ip);
const list = (ips: string[]) => ips.slice(0, 4).join(", ");

const routers: ReadonlySet<ServiceId | null> = new Set(["opnsense", "unifi"]);

function gateway(view: View): Conclusion[] {
	const { network } = view.input.snapshot;
	const recorded = network?.gatewayIp ?? "";
	if (isIpv4(recorded)) {
		const record = recordEvidence("network", "Recorded gateway");
		const answer = view.answered(recorded);
		const subnet = parseRange(network?.subnet ?? "");
		const n = ipToInt(recorded);
		if (subnet && (n < subnet.start || n > subnet.end))
			return [
				conclude("gateway", {
					code: "gateway-outside-subnet",
					key: recorded,
					severity: "problem",
					basis: "recorded",
					confidence: 1,
					summary: `The recorded gateway ${recorded} is not inside the recorded subnet ${subnet.cidr}.`,
					subject: { ip: recorded },
					evidence: [record],
				}),
			];
		if (answer)
			return [
				conclude("gateway", {
					code: "gateway-answers",
					key: recorded,
					severity: "info",
					basis: "observed",
					confidence: 0.95,
					summary: `The recorded gateway ${recorded} answers.`,
					subject: { ip: recorded },
					evidence: [record, observationEvidence(answer, "It answered")],
				}),
			];
		if (!view.scanned(recorded)) return [];
		return [
			conclude("gateway", {
				code: "gateway-silent",
				key: recorded,
				severity: "info",
				basis: "inferred",
				confidence: 0.3,
				summary: `Ancharr could not tell whether the recorded gateway ${recorded} is right: it did not answer the scan. Many routers ignore scans.`,
				subject: { ip: recorded },
				evidence: [record],
			}),
		];
	}
	const router = view.candidates.find((c) => routers.has(c.service));
	const usual = view.observations.find(
		(o) => o.kind === "port-open" && /\.(?:1|254)$/.test(o.ip),
	);
	const ip = router?.ip ?? usual?.ip;
	if (!ip) return [];
	const answer = view.answered(ip);
	return [
		conclude("gateway", {
			code: "gateway-likely",
			key: ip,
			severity: "info",
			basis: "inferred",
			confidence: router ? 0.8 : 0.5,
			summary: router
				? `${ip} is probably the gateway: router software answers there.`
				: `${ip} is probably the gateway: it answers on the address routers usually take.`,
			subject: { ip },
			evidence: [answer && observationEvidence(answer, "It answered")],
		}),
	];
}

/** "192.168.1.100-192.168.1.199", or only the last number after the dash. */
function parsePool(text: string): { start: number; end: number } | null {
	const match =
		/(\d+(?:\.\d+){3})\s*(?:-|\u2013|\u2014|to)\s*(\d+(?:\.\d+){3}|\d{1,3})/.exec(
			text,
		);
	if (!match || !isIpv4(match[1])) return null;
	const last = match[2].includes(".")
		? match[2]
		: match[1].replace(/\d+$/, match[2]);
	if (!isIpv4(last) || ipToInt(last) < ipToInt(match[1])) return null;
	return { start: ipToInt(match[1]), end: ipToInt(last) };
}

function dhcp(view: View): Conclusion[] {
	const { snapshot, connections } = view.input;
	const pool = parsePool(snapshot.network?.dhcpPool ?? "");
	if (!pool)
		return [
			conclude("dhcp", {
				code: "dhcp-unknown",
				key: "network",
				severity: "info",
				basis: "recorded",
				confidence: 1,
				summary:
					"Ancharr does not know which addresses your router gives out by itself (its DHCP range). The router's settings show them.",
				subject: {},
				evidence: [
					recordEvidence("network", "Nothing is recorded about it yet"),
				],
			}),
		];
	const relied = new Set([
		...snapshot.services.map((s) => s.ip),
		...connections.map((c) => connectionAddress(c) ?? ""),
	]);
	return view.hosts
		.filter((h) => isIpv4(h.ip) && relied.has(h.ip))
		.filter((h) => ipToInt(h.ip) >= pool.start && ipToInt(h.ip) <= pool.end)
		.map((h) =>
			conclude("dhcp", {
				code: "address-in-dhcp-range",
				key: h.id,
				severity: "warning",
				basis: "inferred",
				confidence: 0.6,
				summary: `Host ${h.id} at ${h.ip} runs services inside the DHCP range. Unless the router reserves it, the address can change.`,
				subject: { hostId: h.id, ip: h.ip },
				evidence: [
					recordEvidence("network", "Recorded DHCP range"),
					recordEvidence(`host:${h.id}`, "Recorded address"),
				],
			}),
		);
}

const dnsServices: ReadonlySet<ServiceId | null> = new Set([
	"technitium",
	"pihole",
	"adguard",
]);

function dns(view: View): Conclusion[] {
	const { snapshot, connections } = view.input;
	const out: Conclusion[] = [];
	const servers = new Map<string, TopologyEvidence | undefined>();
	for (const c of connections)
		if (dnsServices.has(c.driver) && c.reading?.ok) {
			const ip = connectionAddress(c) ?? "";
			if (!isIpv4(ip)) continue;
			servers.set(ip, {
				source: "reading",
				ref: c.id,
				text: `${driverLabels[c.driver]} answered`,
				at: c.reading.checkedAt,
			});
		}
	for (const c of view.candidates)
		if (dnsServices.has(c.service) && !servers.has(c.ip)) {
			const open = view.observed(c.ip, "port-open", c.port);
			servers.set(c.ip, open && observationEvidence(open, "Identified there"));
		}
	for (const [ip, evidence] of servers)
		out.push(
			conclude("dns", {
				code: "dns-server",
				key: ip,
				severity: "info",
				basis: "observed",
				confidence: 0.9,
				summary: `${ip} is a DNS server on this network.`,
				subject: { ip },
				evidence: [evidence],
			}),
		);
	const { primaryDns, secondaryDns } = snapshot.network ?? {};
	const record = recordEvidence("network", "Recorded DNS servers");
	if (primaryDns && isPrivateIpv4(primaryDns) && !servers.has(primaryDns)) {
		const open = view.observed(primaryDns, "port-open", 53);
		if (!open && view.tried(primaryDns, 53))
			out.push(
				conclude("dns", {
					code: "dns-primary-silent",
					key: primaryDns,
					severity: "info",
					basis: "inferred",
					confidence: 0.3,
					summary: `Ancharr could not tell whether the recorded DNS server ${primaryDns} works: it did not answer over TCP, and most DNS uses UDP.`,
					subject: { ip: primaryDns },
					evidence: [record],
				}),
			);
	}
	if (
		primaryDns &&
		isPrivateIpv4(primaryDns) &&
		secondaryDns &&
		isIpv4(secondaryDns) &&
		!isLocal(secondaryDns)
	)
		out.push(
			conclude("dns", {
				code: "dns-public-secondary",
				key: secondaryDns,
				severity: "warning",
				basis: "inferred",
				confidence: 0.7,
				summary: `The second DNS server ${secondaryDns} is on the internet and does not know private names, so they fail whenever a device picks it.`,
				subject: { ip: secondaryDns },
				evidence: [record],
			}),
		);
	// The same name answered differently by two servers.
	const names = new Set(view.records.map((r) => r.name));
	const ids = [...new Set(view.records.map((r) => r.connection.id))];
	for (const name of ids.length > 1 ? names : []) {
		if (name.startsWith("*.")) continue;
		const answers = ids
			.flatMap((id) => view.fromRecords(name, id) ?? [])
			.filter((answer) => answer.addresses.length > 0);
		const sets = new Set(answers.map((a) => [...a.addresses].sort().join()));
		if (sets.size < 2) continue;
		out.push(
			conclude("dns", {
				code: "dns-servers-disagree",
				key: name,
				severity: "warning",
				basis: "observed",
				confidence: 0.9,
				summary: `Two DNS servers give different addresses for one name: ${[...sets].slice(0, 3).join(" and ")}.`,
				names: [name],
				subject: {},
				evidence: answers.flatMap((a) => a.evidence),
			}),
		);
	}
	return out;
}

function splitDns(view: View): Conclusion[] {
	const out: Conclusion[] = [];
	const names = new Set(
		view.routes.flatMap((r) => r.names).filter((n) => !n.startsWith("*.")),
	);
	for (const l of view.input.discovery?.leads ?? [])
		if (!isIpv4(l.host.text)) names.add(l.host.text);
	const routed = (name: string) =>
		view.routes.some((r) => r.names.some((p) => nameCovers(p, name)));
	for (const name of names) {
		const looked = view.fromLookup(name);
		const known = view.fromRecords(name);
		const all = [
			...new Set([...(looked?.addresses ?? []), ...(known?.addresses ?? [])]),
		];
		const local = all.filter(isLocal);
		const outside = all.filter((ip) => !isLocal(ip));
		const evidence = [...(known?.evidence ?? []), ...(looked?.evidence ?? [])];
		if (local.length > 0 && outside.length > 0)
			out.push(
				conclude("split-dns", {
					code: "split-answers",
					key: name,
					severity: "warning",
					basis: "observed",
					confidence: 0.85,
					summary: `One name has a private address (${list(local)}) and a public one (${list(outside)}). Which one a device gets depends on the DNS server it asks.`,
					names: [name],
					subject: {},
					evidence,
				}),
			);
		else if (outside.length > 0 && routed(name))
			out.push(
				conclude("split-dns", {
					code: "route-name-public-only",
					key: name,
					severity: "warning",
					basis: "observed",
					confidence: 0.8,
					summary: `A proxied name resolves only to a public address (${list(outside)}), so devices at home go out through the router to reach it.`,
					names: [name],
					subject: {},
					evidence,
				}),
			);
	}
	return out;
}

/** What is known about the place a route forwards to. */
function upstream(view: View, route: ProxyRoute): Conclusion | null {
	const { upstream, connection, item } = route;
	const base = {
		key: `${connection.id}/${item.id}`,
		names: route.names,
		subject: { connectionId: connection.id } as Conclusion["subject"],
	};
	if (!upstream || upstream.host === "localhost") return null;
	const { host, port } = upstream;
	if (/\b(?:exited|dead)\b/.test(route.container?.labels?.state ?? ""))
		return conclude("route", {
			...base,
			code: "upstream-container-stopped",
			severity: "problem",
			// The route names it; that it is this container is a match.
			basis: "inferred",
			confidence: 0.8,
			summary: "A proxy route forwards to a container that is stopped.",
			evidence: [route.evidence],
		});
	if (host.startsWith("127.")) return null;
	if (isIpv4(host) && !isLocal(host))
		return conclude("route", {
			...base,
			code: "upstream-not-private",
			severity: "warning",
			basis: "observed",
			confidence: 0.95,
			summary: `A proxy route forwards to ${host}:${port}, which is not a private address.`,
			subject: { ...base.subject, ip: host, port },
			evidence: [route.evidence],
		});
	const endpoints = upstreamEndpoints(view, route);
	if (openEndpoint(view, endpoints)) return null;
	const target = endpoints[0];
	const alive = target && view.answered(target.ip);
	if (!alive || !endpoints.every((e) => view.tried(e.ip, e.port)))
		return conclude("route", {
			...base,
			code: "upstream-unknown",
			severity: "info",
			basis: "inferred",
			confidence: 0.3,
			summary:
				"Ancharr could not tell whether the service behind a proxy route works: it did not reach it directly.",
			subject: { ...base.subject, ...target },
			evidence: [route.evidence],
		});
	return conclude("route", {
		...base,
		code: "upstream-port-closed",
		severity: "warning",
		basis: "inferred",
		confidence: 0.6,
		summary: `A proxy route forwards to ${target.ip}:${target.port}. That device answers, but not on that port. A firewall on it can also cause this.`,
		subject: { ...base.subject, ...target },
		evidence: [
			route.evidence,
			observationEvidence(alive, "The device answered"),
		],
	});
}

function upstreamEndpoints(view: View, route: ProxyRoute) {
	if (route.endpoints.length > 0 || route.container || !route.upstream)
		return route.endpoints;
	const { host, port } = route.upstream;
	return (view.resolve(host)?.addresses ?? [])
		.filter(isPrivateIpv4)
		.map((ip) => ({ ip, port }));
}

function openEndpoint(view: View, endpoints: { ip: string; port: number }[]) {
	for (const { ip, port } of endpoints) {
		const open = view.observed(ip, "port-open", port);
		if (open) return open;
	}
}

const proxyServices: ReadonlySet<ServiceId> = new Set([
	"npm",
	"caddy",
	"traefik",
]);

/** The same name on every other proxy Ancharr can read. */
function servedElsewhere(view: View, route: ProxyRoute, name: string) {
	return view.routes.filter(
		(r) =>
			r.connection.id !== route.connection.id &&
			r.names.some((pattern) => nameCovers(pattern, name)),
	);
}

function routeName(
	view: View,
	route: ProxyRoute,
	name: string,
	upstreamOk: boolean,
): Conclusion | null {
	const base = {
		key: `${route.connection.id}/${name}`,
		names: [name],
		subject: { connectionId: route.connection.id },
	};
	const resolved = view.resolve(name);
	if (!resolved || resolved.addresses.length === 0) {
		const proof = view.missingFromDns(name);
		if (!proof) return null;
		return conclude("route", {
			...base,
			code: "route-name-missing-in-dns",
			severity: "problem",
			basis: "observed",
			confidence: 0.9,
			summary:
				"The proxy serves a name that has no address record in its DNS zone.",
			evidence: [route.evidence, proof],
		});
	}
	const local = resolved.addresses.filter(isLocal);
	// Public-only names are a split DNS finding.
	if (local.length === 0 || route.proxyIps.length === 0) return null;
	if (!local.some((ip) => route.proxyIps.includes(ip))) {
		// The name may belong to another proxy, read or only recognized by the scan.
		if (
			servedElsewhere(view, route, name).some((r) =>
				local.some((ip) => r.proxyIps.includes(ip)),
			) ||
			view.candidates.some(
				(c) =>
					c.service && proxyServices.has(c.service) && local.includes(c.ip),
			)
		)
			return null;
		// An address nobody recorded can be a second address of the proxy's own device.
		const other = local.find(
			(ip) =>
				view.hostAt(ip) ||
				upstreamEndpoints(view, route).some((e) => e.ip === ip),
		);
		if (!other)
			return conclude("route", {
				...base,
				code: "name-target-unknown",
				severity: "info",
				basis: "inferred",
				confidence: 0.3,
				summary: `Ancharr could not tell whether a proxied name reaches its proxy: it points to ${list(local)}, which is not recorded for any device.`,
				subject: { ...base.subject, ip: local[0] },
				evidence: [route.evidence, ...resolved.evidence],
			});
		return conclude("route", {
			...base,
			code: "name-bypasses-proxy",
			severity: "warning",
			basis: "inferred",
			confidence: 0.7,
			summary: `A proxied name points to ${list(local)} instead of the proxy at ${route.proxyIps[0]}.`,
			subject: { ...base.subject, ip: other },
			evidence: [route.evidence, ...resolved.evidence],
		});
	}
	const open = openEndpoint(view, upstreamEndpoints(view, route));
	if (!upstreamOk || !open) return null;
	return conclude("route", {
		...base,
		code: "route-complete",
		severity: "info",
		// Each hop was seen, but nothing saw the proxy itself serve the name.
		basis: "inferred",
		confidence: 0.8,
		summary: `Name, proxy and service connect: DNS points to the proxy at ${route.proxyIps[0]}, and ${open.ip}:${open.port} answers behind it.`,
		subject: { ...base.subject, ip: open.ip, port: open.port ?? undefined },
		evidence: [
			route.evidence,
			...resolved.evidence,
			observationEvidence(open, "The service port is open"),
		],
	});
}

function routeFindings(view: View): Conclusion[] {
	const out: Conclusion[] = [];
	for (const route of view.routes) {
		if (route.item.status === "error")
			out.push(
				conclude("route", {
					code: "route-error",
					key: `${route.connection.id}/${route.item.id}`,
					severity: "problem",
					basis: "observed",
					confidence: 0.95,
					summary: "The proxy reports an error for one of its routes.",
					names: route.names,
					subject: { connectionId: route.connection.id },
					evidence: [route.evidence],
				}),
			);
		const target = upstream(view, route);
		if (target) out.push(target);
		for (const name of route.names) {
			if (name.startsWith("*.")) continue;
			const found = routeName(view, route, name, !target);
			if (found) out.push(found);
		}
	}
	// A recorded name that neither DNS nor a proxy knows.
	for (const s of view.input.snapshot.services) {
		const name = s.domain?.toLowerCase();
		const proof = name ? view.missingFromDns(name) : null;
		if (!name || !proof) continue;
		if (view.routes.some((r) => r.names.some((p) => nameCovers(p, name))))
			continue;
		out.push(
			conclude("route", {
				code: "recorded-name-missing",
				key: s.id,
				severity: "warning",
				basis: "inferred",
				confidence: 0.8,
				summary: `Service ${s.id} is recorded with a name that has no address record in its DNS zone.`,
				names: [name],
				subject: { serviceId: s.id },
				evidence: [recordEvidence(`service:${s.id}`, "Recorded name"), proof],
			}),
		);
	}
	return out;
}

/** A TLS wildcard covers exactly one label. */
function certificateCovers(pattern: string, name: string): boolean {
	return (
		nameCovers(pattern, name) &&
		(!pattern.startsWith("*.") ||
			!name.slice(0, 1 - pattern.length).includes("."))
	);
}

const dayMs = 86_400_000;

/** The state of the certificate Ancharr itself saw on a pinned connection. */
function connectionCertificate(view: View, connection: Provider): Conclusion[] {
	const { reading, driver, id } = connection;
	const seen = reading?.certificate;
	if (!reading || !seen) return [];
	const label = driverLabels[driver];
	const report = (
		code: string,
		severity: "problem" | "warning",
		summary: string,
	) =>
		conclude("certificate", {
			code,
			key: id,
			severity,
			basis: "observed",
			confidence: 0.95,
			summary,
			subject: { connectionId: id },
			evidence: [
				{
					source: "reading",
					ref: id,
					text: "Certificate on the connection",
					at: reading.checkedAt,
				},
			],
		});
	const same =
		" Ancharr still connects, because the server proved the same key as before.";
	if (seen.invalid === "name")
		return [
			report(
				"certificate-invalid-name",
				"problem",
				`The certificate of the ${label} connection is now for another name.${same}`,
			),
		];
	if (seen.invalid === "authority")
		return [
			report(
				"certificate-invalid-authority",
				"problem",
				`The certificate of the ${label} connection no longer validates.${same}`,
			),
		];
	const end = Date.parse(seen.expiresAt);
	const left = (end - view.input.now.getTime()) / dayMs;
	const date = new Date(end).toISOString().slice(0, 10);
	if (left <= 0)
		return [
			report(
				"certificate-ended",
				"problem",
				`The certificate of the ${label} connection ended on ${date}.${reading.ok ? same : ""}`,
			),
		];
	// Automatic renewal usually happens in the last month, so a known renewer gets longer.
	if (
		left >
		(seen.renewed ? certificateWarnDays.renewed : certificateWarnDays.unrenewed)
	)
		return [];
	return [
		report(
			"certificate-expires",
			"warning",
			`The certificate of the ${label} connection ends on ${date}, and it has not been renewed yet.`,
		),
	];
}

function certificates(view: View): Conclusion[] {
	const out = view.input.connections.flatMap((c) =>
		connectionCertificate(view, c),
	);
	for (const route of view.routes) {
		const base = {
			key: `${route.connection.id}/${route.item.id}`,
			names: route.names,
			subject: { connectionId: route.connection.id },
		};
		if (route.names.length === 0) continue;
		if (!route.tls) {
			// Another proxy may put HTTPS in front of the same names.
			if (
				route.names.some((name) =>
					servedElsewhere(view, route, name).some((r) => r.tls),
				)
			)
				continue;
			out.push(
				conclude("certificate", {
					...base,
					code: "route-without-https",
					// Worth attention where the same proxy already serves others over HTTPS.
					severity: view.routes.some(
						(r) => r.tls && r.connection.id === route.connection.id,
					)
						? "warning"
						: "info",
					basis: "inferred",
					confidence: 0.8,
					summary:
						"A proxy route has no certificate in the proxy that serves it, so it is served over HTTP there.",
					evidence: [route.evidence],
				}),
			);
			continue;
		}
		const seen = view.observations.filter(
			(o) =>
				o.kind === "tls-name" &&
				o.port === 443 &&
				route.proxyIps.includes(o.ip),
		);
		if (seen.length === 0) continue;
		const names = route.names.filter((n) => !n.startsWith("*."));
		const proof = names.map((n) =>
			seen.find((o) => certificateCovers(o.value.text.toLowerCase(), n)),
		);
		const covered = proof.every((o) => o !== undefined);
		out.push(
			conclude("certificate", {
				...base,
				code: covered ? "certificate-covers" : "certificate-not-seen",
				severity: "info",
				basis: "inferred",
				confidence: covered ? 0.8 : 0.4,
				summary: covered
					? "The proxy presented a certificate that covers this route."
					: "The scan did not see a certificate that covers every name of this route.",
				evidence: [
					route.evidence,
					...(covered ? proof : seen).map(
						(o) => o && observationEvidence(o, "Certificate name"),
					),
				],
			}),
		);
	}
	return out;
}

function tailscale(view: View): Conclusion[] {
	const out: Conclusion[] = [];
	const devices = view.items("tailscale", "device");
	const lan = parseRange(view.input.snapshot.network?.subnet ?? "");
	let lanRouted = false;
	for (const { connection, item } of devices) {
		const cidrs = (key: string) =>
			(item.labels?.[key] ?? "")
				.split(",")
				.flatMap((cidr) => parseRange(cidr) ?? []);
		const base = {
			names: [item.name],
			subject: { connectionId: connection.id },
			evidence: [readingEvidence(connection, item, "Tailscale device")],
			basis: "observed" as const,
		};
		const routes = cidrs("routes");
		for (const { cidr, start, end } of routes) {
			const up = item.status === "online";
			if (lan && start <= lan.start && end >= lan.end) lanRouted = true;
			out.push(
				conclude("tailscale", {
					...base,
					code: up ? "subnet-route" : "subnet-router-down",
					key: `${connection.id}/${item.id}/${cidr}`,
					severity: up ? "info" : "problem",
					confidence: 0.95,
					summary: up
						? `A Tailscale device carries traffic to ${cidr}.`
						: `The Tailscale device that carries traffic to ${cidr} is not online.`,
				}),
			);
		}
		const expires = Date.parse(item.labels?.expires ?? "");
		const left = (expires - view.input.now.getTime()) / dayMs;
		// A date before Tailscale existed means "none".
		if (routes.length > 0 && expires > Date.UTC(2019) && left <= 30) {
			const date = new Date(expires).toISOString().slice(0, 10);
			const over = left <= 0;
			out.push(
				conclude("tailscale", {
					...base,
					code: over
						? "subnet-router-key-expired"
						: "subnet-router-key-expires",
					key: `${connection.id}/${item.id}`,
					severity: over ? "problem" : "warning",
					confidence: 0.95,
					summary: over
						? `The key of the Tailscale device that carries ${routes[0].cidr} expired on ${date}, so that route no longer works.`
						: `The key of the Tailscale device that carries ${routes[0].cidr} expires on ${date}. Remote access stops then.`,
				}),
			);
		}
		for (const { cidr } of cidrs("unapproved"))
			out.push(
				conclude("tailscale", {
					...base,
					code: "subnet-route-unapproved",
					key: `${connection.id}/${item.id}/${cidr}`,
					severity: "warning",
					confidence: 0.95,
					summary: `A Tailscale device offers ${cidr}, but the route is not approved, so it does nothing yet.`,
				}),
			);
	}
	const first = devices[0];
	if (first && lan && !lanRouted)
		out.push(
			conclude("tailscale", {
				code: "lan-not-routed",
				key: lan.cidr,
				severity: "info",
				basis: "inferred",
				confidence: 0.8,
				summary: `No Tailscale device carries the home network ${lan.cidr}, so only devices with Tailscale are reachable away from home.`,
				subject: { connectionId: first.connection.id },
				evidence: devices.map(({ connection, item }) =>
					readingEvidence(connection, item, "Tailscale device"),
				),
			}),
		);
	return out;
}

function addresses(view: View): Conclusion[] {
	const out: Conclusion[] = [];
	const group = <T>(items: T[], keys: (item: T) => string[]) => {
		const map = new Map<string, T[]>();
		for (const item of items)
			for (const key of new Set(keys(item)))
				map.set(key, [...(map.get(key) ?? []), item]);
		return [...map].filter(([, members]) => members.length > 1);
	};
	for (const [ip, hosts] of group(view.hosts, (h) => [h.ip, ...h.aliasIps]))
		out.push(
			conclude("address", {
				code: "duplicate-address",
				key: ip,
				severity: "problem",
				basis: "recorded",
				confidence: 1,
				summary: `${ip} is recorded for more than one host: ${hosts.map((h) => h.id).join(", ")}.`,
				subject: { ip },
				evidence: hosts.map((h) =>
					recordEvidence(`host:${h.id}`, "Recorded address"),
				),
			}),
		);
	for (const [endpoint, services] of group(
		view.input.snapshot.services,
		(s) => [`${s.ip}:${s.port}`],
	)) {
		// Different names on one address and port are virtual hosts.
		const names = services.flatMap((s) => s.domain?.toLowerCase() ?? []);
		if (new Set(names).size === services.length) continue;
		out.push(
			conclude("address", {
				code: "duplicate-endpoint",
				key: endpoint,
				severity: "warning",
				basis: "recorded",
				confidence: 1,
				summary: `${endpoint} is recorded for more than one service: ${services.map((s) => s.id).join(", ")}.`,
				subject: { ip: services[0].ip, port: services[0].port },
				evidence: services.map((s) =>
					recordEvidence(`service:${s.id}`, "Recorded endpoint"),
				),
			}),
		);
	}
	return out;
}

/** One of these per device, whichever of its ports the scan recognized. */
const onePerHost: ReadonlySet<Driver> = new Set([
	"technitium",
	"pihole",
	"npm",
	"caddy",
	"synology",
	"ugreen",
	"adguard",
	"traefik",
	"unifi",
	"opnsense",
]);

function monitoring(view: View): Conclusion[] {
	const out: Conclusion[] = [];
	const { connections, snapshot } = view.input;
	const saved = new Set(
		connections.flatMap((c) => {
			const at = urlHost(c.baseUrl);
			return at
				? [`${at.host}:${at.port}`, `${connectionAddress(c)}:${at.port}`]
				: [];
		}),
	);
	const upstreamsOf = (name: string) =>
		view.routes
			.filter((r) => r.names.some((p) => nameCovers(p, name)))
			.flatMap((r) => upstreamEndpoints(view, r));
	for (const c of view.candidates) {
		if (!c.service) continue;
		const places = c.hostHeader
			? [{ ip: c.hostHeader, port: c.port }, ...upstreamsOf(c.hostHeader)]
			: [{ ip: c.ip, port: c.port }];
		if (places.some((p) => saved.has(`${p.ip}:${p.port}`))) continue;
		if (
			connections.some((o) => {
				const host = urlHost(o.baseUrl)?.host;
				return (
					o.driver === c.driver &&
					(host === c.hostHeader ||
						(onePerHost.has(o.driver) && connectionAddress(o) === c.ip))
				);
			})
		)
			continue;
		// The same service already counted at its own address.
		const direct = view.candidates.some(
			(o) =>
				!o.hostHeader &&
				o.service === c.service &&
				[...places, { ip: c.ip, port: c.port }].some(
					(p) => p.ip === o.ip && p.port === o.port,
				),
		);
		if (c.hostHeader && direct) continue;
		const open = view.observed(c.ip, "port-open", c.port);
		if (c.driver === "docker" && dockerDaemonPorts.has(c.port)) {
			out.push(
				conclude("monitoring", {
					code: "docker-daemon-open",
					key: `${c.ip}:${c.port}`,
					severity: "problem",
					basis: "observed",
					confidence: c.confidence,
					summary: `A Docker daemon answers without a password at ${c.ip}:${c.port}. Any device that reaches it can control that host. Ancharr does not connect there.`,
					subject: { ip: c.ip, port: c.port },
					evidence: [open && observationEvidence(open, "It answered")],
				}),
			);
			continue;
		}
		out.push(
			conclude("monitoring", {
				code: c.driver ? "service-not-connected" : "service-unsupported",
				// One name answers on 80 and 443 alike.
				key: c.hostHeader
					? `${c.hostHeader}/${c.service}`
					: `${c.ip}:${c.port}`,
				severity: c.driver ? "warning" : "info",
				basis: "observed",
				confidence: c.confidence,
				summary: c.driver
					? `${c.name} at ${c.ip}:${c.port} is not connected, so Ancharr does not watch it.`
					: `${c.name} runs at ${c.ip}:${c.port}. Ancharr has no connection type for it.`,
				names: c.hostHeader ? [c.hostHeader] : [],
				subject: { ip: c.ip, port: c.port },
				evidence: [open && observationEvidence(open, "It answered")],
			}),
		);
	}
	for (const c of connections) {
		const failed = c.reading?.ok === false;
		if (!failed && c.schedule) continue;
		out.push(
			conclude("monitoring", {
				code: failed ? "connection-failing" : "connection-not-scheduled",
				key: c.id,
				severity: failed ? "problem" : "warning",
				basis: failed ? "observed" : "recorded",
				confidence: 1,
				summary: failed
					? `The last check of the ${driverLabels[c.driver]} connection failed.`
					: `The ${driverLabels[c.driver]} connection has no automatic checks.`,
				subject: { connectionId: c.id },
				evidence: [
					failed
						? {
								source: "reading",
								ref: c.id,
								text: "Failed check",
								at: c.reading?.checkedAt,
							}
						: recordEvidence(`connection:${c.id}`, "Saved connection"),
				],
			}),
		);
	}
	for (const s of snapshot.services) {
		const probed =
			s.probe && typeof s.probe === "object" && Object.keys(s.probe).length > 0;
		if (
			probed ||
			// A connection by another name at the same proxy says nothing about this one.
			saved.has(
				`${isBehindProxy(s) ? s.domain?.toLowerCase() : s.ip}:${s.port}`,
			)
		)
			continue;
		out.push(
			conclude("monitoring", {
				code: "recorded-service-not-watched",
				key: s.id,
				severity: "info",
				basis: "recorded",
				confidence: 0.9,
				summary: `Service ${s.id} is recorded, but no connection or probe watches it.`,
				subject: { serviceId: s.id, ip: s.ip, port: s.port },
				evidence: [recordEvidence(`service:${s.id}`, "Recorded service")],
			}),
		);
	}
	return out;
}

const failing =
	/\b(?:degraded|failed|failing|faulted|critical|crashed|offline|unavailable|error)\b/i;
const single = /\braid\s*0\b|\bjbod\b|\bbasic\b|\bsingle\b|\bstripe/i;
/** "striped mirror" and "single parity" survive a failed drive. */
const redundant =
	/mirror|parity|raid\s*-?z|raid\s*-?(?:1|5|6)|raid\s*0\s*\+\s*1/i;

function storage(view: View): Conclusion[] {
	const out: Conclusion[] = [];
	const { storageWarnPercent, storageCriticalPercent } = defaultRoutineOptions;
	for (const connection of view.readable)
		for (const item of connection.reading?.items ?? []) {
			if (item.kind !== "drive") continue;
			const base = {
				key: `${connection.id}/${item.id}`,
				basis: "observed" as const,
				confidence: 0.95,
				names: [item.name],
				subject: { connectionId: connection.id },
				evidence: [readingEvidence(connection, item, "Storage reading")],
			};
			const disk = item.labels?.type === "drive";
			if (failing.test(item.status))
				out.push(
					conclude("storage", {
						...base,
						code: disk ? "drive-failing" : "storage-degraded",
						severity: "problem",
						summary: disk
							? "A drive reports a fault."
							: "A storage pool or volume reports a fault. Another drive failure could lose data.",
					}),
				);
			// A drive's progress is not how full it is.
			if (disk || (item.progress ?? 0) < storageWarnPercent) continue;
			out.push(
				conclude("storage", {
					...base,
					code: "storage-filling",
					severity:
						(item.progress ?? 0) >= storageCriticalPercent
							? "problem"
							: "warning",
					summary: `A storage volume is ${Math.round(item.progress ?? 0)}% full.`,
				}),
			);
		}
	for (const host of view.hosts)
		for (const volume of host.volumes)
			if (single.test(volume.raid) && !redundant.test(volume.raid))
				out.push(
					conclude("storage", {
						code: "volume-without-redundancy",
						key: volume.id,
						severity: "warning",
						basis: "recorded",
						confidence: 0.8,
						summary: `A volume on host ${host.id} is recorded without redundancy, so one failed drive loses its data.`,
						names: [volume.name],
						subject: { hostId: host.id },
						evidence: [
							recordEvidence(`host:${host.id}`, "Recorded volume layout"),
						],
					}),
				);
	return out;
}

const order = { problem: 0, warning: 1, info: 2 } as const;

/**
 * What the network looks like and what is wrong with it, from knowledge, saved readings and
 * discovery alone. No model, no network and no clock but the one it is given.
 */
export function assessTopology(input: TopologyInput): Conclusion[] {
	const view = buildView(input);
	const all = [
		gateway,
		dhcp,
		dns,
		splitDns,
		routeFindings,
		certificates,
		tailscale,
		addresses,
		monitoring,
		storage,
	].flatMap((assess) => assess(view));
	const unique = new Map(all.map((c) => [c.id, c]));
	return [...unique.values()].sort(
		(a, b) => order[a.severity] - order[b.severity],
	);
}
