import { type Provider, scheduleLabels } from "#/lib/adapters/providers";
import { nameCovers } from "#/lib/discovery/seeds";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import { matchAdGuardA } from "#/lib/topology/adguard";
import { connectionHealth } from "./connection-health";
import type { SetupDevice, SetupRunView } from "./setup-agent-client";

type Inventory = KnowledgeArchive["inventory"];

/** Device profiles set editable address defaults and a role for the reviewed record. */
export const profileDefaults = {
	host: {
		port: "443",
		scheme: "https",
		role: "Network host",
		hint: "Server, computer or workstation",
	},
	storage: {
		port: "443",
		scheme: "https",
		role: "Storage appliance",
		hint: "NAS or file server",
	},
	synology: {
		port: "5001",
		scheme: "https",
		role: "Synology NAS",
		hint: "DSM HTTPS admin port 5001 by default",
	},
	network: {
		port: "443",
		scheme: "https",
		role: "Network appliance",
		hint: "Router, switch, firewall or access point",
	},
	bridge: {
		port: "443",
		scheme: "https",
		role: "Smart-home bridge",
		hint: "A dedicated hub for smart devices",
	},
	homebridge: {
		port: "8581",
		scheme: "http",
		role: "Homebridge",
		hint: "Smart-home bridge on its own LAN address",
	},
	peripheral: {
		port: "443",
		scheme: "https",
		role: "Peripheral",
		hint: "Printer, camera or speaker",
	},
	generic: {
		port: "9443",
		scheme: "https",
		role: UNKNOWN_KIND,
		hint: "Choose a kind later",
	},
} as const;
export type DeviceProfile = keyof typeof profileDefaults;

/** Port and protocol after a profile switch; values the user changed are kept. */
export function switchProfile(
	current: { port: string; scheme: "https" | "http" },
	from: DeviceProfile,
	to: DeviceProfile,
): { port: string; scheme: "https" | "http" } {
	const was = profileDefaults[from];
	const next = profileDefaults[to];
	return {
		port: current.port === was.port ? next.port : current.port,
		scheme: current.scheme === was.scheme ? next.scheme : current.scheme,
	};
}

/** Saved-connection evidence only: what the provider record says, never a device check. */
export interface ConnectionEvidence {
	id: string;
	name: string;
	check:
		| { state: "none" }
		| { state: "succeeded"; at: string }
		| { state: "failed"; at: string };
	schedule: string;
}

/**
 * Saved Synology connections whose address is exactly this IP. No fuzzy matching;
 * more than one is reported as ambiguous rather than picking one.
 */
export function synologyConnection(
	providers: Provider[],
	ip: string,
): ConnectionEvidence | { ambiguous: number } | undefined {
	const matches = providers.filter(
		(p) => p.driver === "synology" && ip && hostnameOf(p.baseUrl) === ip,
	);
	if (matches.length > 1) return { ambiguous: matches.length };
	const [match] = matches;
	if (!match) return;
	const { reading, schedule } = match;
	return {
		id: match.id,
		name: match.name,
		check: !reading
			? { state: "none" }
			: reading.ok
				? { state: "succeeded", at: reading.checkedAt }
				: { state: "failed", at: reading.checkedAt },
		schedule: schedule
			? scheduleLabels[schedule.intervalMinutes]
			: "Automatic checks off",
	};
}

/** Values the Add Device form has already validated. */
export interface OnboardingValues {
	name: string;
	ip: string;
	port: string;
	scheme: "https" | "http";
	label: string;
}

export type HostnameCheck =
	| { state: "none" }
	| { state: "available"; fqdn: string }
	| { state: "unknown"; fqdn: string; reason: string }
	| {
			state: "taken";
			fqdn: string;
			owner: string;
			existing: string;
			source: string;
			dnsNotice?: string;
			suggestion?: string;
	  };

interface HostnameOptions {
	dns?: { providers?: Provider[]; now?: number };
	skipService?: string;
}

/** Read-only plan: only `kb` can be saved today; DNS, proxy and probe stay previews. */
export interface OnboardingPreview {
	hostId: string;
	adminTarget: string;
	addressConflict?: string;
	hostname: HostnameCheck;
	dns?: { provider: string; server: string; record: string };
	proxy?: { provider: string; route: string };
	probe: string;
	kb: { id: string; name: string; role: string; ip: string; url: string };
}

/** Same slug rule the server applies to host IDs. */
export function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
}

function hostnameOf(url?: string) {
	try {
		return url ? new URL(url).hostname.toLowerCase() : "";
	} catch {
		return "";
	}
}

interface NameOwner {
	owner: string;
	existing: string;
	source: string;
}

/** Who already answers for a name in the zone, from the saved inventory. */
function nameOwner(
	inventory: Inventory,
	fqdn: string,
	label: string,
	planned?: string,
	skipService?: string,
): NameOwner[] {
	const owners: NameOwner[] = [];
	for (const s of inventory.services ?? [])
		if (
			s.id !== skipService &&
			(s.domain?.toLowerCase() === fqdn || hostnameOf(s.url) === fqdn)
		)
			owners.push({
				owner: s.name,
				existing: s.ip,
				source: `KB inventory · ${s.name}`,
			});
	for (const h of inventory.hosts ?? [])
		if (
			h.id !== planned &&
			(h.id.toLowerCase() === label || hostnameOf(h.url) === fqdn)
		)
			owners.push({
				owner: h.name,
				existing: h.ip,
				source: `KB inventory · ${h.name}`,
			});
	return owners;
}

function dnsOwners(
	providers: Provider[] | undefined,
	domain: string,
	fqdn: string,
	now = Date.now(),
): { owners: NameOwner[]; problem?: string } {
	if (!providers)
		return {
			owners: [],
			problem:
				"Saved DNS readings are missing, so this name's availability is unknown.",
		};
	const connections = providers.filter(
		(provider) =>
			provider.driver === "technitium" ||
			provider.driver === "pihole" ||
			provider.driver === "adguard",
	);
	if (!connections.length)
		return {
			owners: [],
			problem:
				"No saved DNS reading is available, so this name's availability is unknown.",
		};
	const owners: NameOwner[] = [];
	const problems: string[] = [];
	for (const provider of connections) {
		const health = connectionHealth(provider, now);
		if (health.state === "unchecked") {
			problems.push(`${provider.name} has no saved DNS reading.`);
			continue;
		}
		if (health.state === "failed") {
			problems.push(`${provider.name}'s last DNS check failed.`);
			continue;
		}
		if (health.state === "stale") {
			problems.push(
				health.label === "Check time is unclear"
					? `${provider.name}'s saved DNS reading has an unclear check time.`
					: `${provider.name}'s saved DNS reading is out of date.`,
			);
			continue;
		}
		const reading = provider.reading;
		if (!reading?.ok) continue;
		const matching =
			provider.driver === "adguard"
				? matchAdGuardA(
						fqdn,
						reading.items
							.filter(
								(item) => item.kind === "dns" && !item.id.startsWith("zone:"),
							)
							.map((item) => ({
								item,
								name: item.name,
								type: item.labels?.type,
								disabled: item.status.trim().toLowerCase() === "disabled",
								exception: item.labels?.exception === "true",
								address:
									item.labels?.type === "A" ? (item.detail ?? "") : undefined,
								target:
									item.labels?.type === "CNAME"
										? /^CNAME\s+(\S+)$/i.exec(item.detail ?? "")?.[1]
										: undefined,
							})),
					).rows.map(({ item }) => item)
				: reading.items.filter(
						(item) =>
							item.kind === "dns" &&
							!item.id.startsWith("zone:") &&
							item.status.trim().toLowerCase() !== "disabled" &&
							item.labels?.exception !== "true" &&
							nameCovers(item.name.trim().toLowerCase(), fqdn),
					);
		for (const item of matching) {
			const type = item.labels?.type;
			owners.push({
				owner: provider.name,
				existing: item.detail ?? item.status,
				source: `Saved DNS reading · ${provider.name}${type ? ` · ${type}` : ""}`,
			});
		}
		if (provider.driver === "technitium") {
			const zone = reading.items.find(
				(item) =>
					item.id.startsWith("zone:") &&
					item.name.trim().toLowerCase() === domain,
			);
			if (!zone) {
				problems.push(`${provider.name} has no saved reading for ${domain}.`);
			} else if (zone.labels?.records !== "read") {
				problems.push(
					`${provider.name}'s saved DNS records for ${domain} are ${
						zone.labels?.records === "partial" ? "incomplete" : "unavailable"
					}.`,
				);
			}
		} else if (reading.items.length >= 200) {
			problems.push(`${provider.name}'s saved DNS reading may be incomplete.`);
		}
	}
	return {
		owners,
		...(problems.length && {
			problem: `${problems.join(" ")} Availability is unknown until every saved DNS connection has a fresh, complete reading for this zone.`,
		}),
	};
}

/** Build the review for one device without contacting it or any provider. */
export function previewOnboarding(
	inventory: Inventory,
	values: OnboardingValues,
	options: {
		planned?: { id: string; role: string };
		profile?: DeviceProfile;
		dns?: HostnameOptions["dns"];
	} = {},
): OnboardingPreview {
	const { planned, profile = "generic", dns } = options;
	const { name, ip, port, scheme } = values;
	const hosts = inventory.hosts ?? [];
	const hostId = planned?.id ?? slug(name);
	const adminTarget = `${scheme}://${ip}:${port}`;
	const role = planned?.role || profileDefaults[profile].role;

	const clash = hosts.find(
		(h) =>
			h.id !== planned?.id &&
			(h.id === hostId || h.ip === ip || h.aliasIps?.includes(ip)),
	);
	const addressConflict = clash
		? clash.id === hostId
			? `${clash.name} already uses the ID ${hostId}. Choose another name.`
			: `${ip} already belongs to ${clash.name}${clash.ip === ip ? "" : " as an alias"}. Choose another address.`
		: undefined;

	const hostname = checkHostname(inventory, values.label, name, planned?.id, {
		dns,
	});
	const routed = hostname.state === "available" ? hostname.fqdn : undefined;
	return {
		hostId,
		adminTarget,
		addressConflict,
		hostname,
		...routePreview(inventory, routed, adminTarget, ip),
		probe: `TCP ${ip}:${port}`,
		kb: { id: hostId, name, role, ip, url: adminTarget },
	};
}

/** Check an optional zone name against the KB and, when requested, fresh saved DNS readings. */
export function checkHostname(
	inventory: Inventory,
	rawLabel: string,
	name: string,
	skipHost?: string,
	options: HostnameOptions = {},
): HostnameCheck {
	const label = rawLabel.trim().toLowerCase();
	const domain = inventory.domain?.toLowerCase();
	if (!domain || !label) return { state: "none" };
	const fqdn = `${label}.${domain}`;
	const dns = options.dns
		? dnsOwners(options.dns.providers, domain, fqdn, options.dns.now)
		: { owners: [], problem: undefined };
	const inventoryOwners = nameOwner(
		inventory,
		fqdn,
		label,
		skipHost,
		options.skipService,
	);
	const owners = [...inventoryOwners, ...dns.owners];
	if (!owners.length && dns.problem) {
		return { state: "unknown", fqdn, reason: dns.problem };
	}
	if (!owners.length) return { state: "available", fqdn };
	const base = slug(name) || "device";
	const suggestion = dns.problem
		? undefined
		: [base, ...[2, 3, 4, 5].map((n) => `${base}-${n}`)]
				.filter((candidate) => candidate !== label && candidate.length <= 63)
				.find((candidate) => {
					const candidateFqdn = `${candidate}.${domain}`;
					return (
						!nameOwner(
							inventory,
							candidateFqdn,
							candidate,
							skipHost,
							options.skipService,
						).length &&
						(options.dns
							? !dnsOwners(
									options.dns.providers,
									domain,
									candidateFqdn,
									options.dns.now,
								).owners.length
							: true)
					);
				});
	return {
		state: "taken",
		fqdn,
		owner: owners.map((owner) => owner.owner).join(" + "),
		existing: [...new Set(owners.map((owner) => owner.existing))].join(" + "),
		source: owners.map((owner) => owner.source).join(" + "),
		...(dns.problem && { dnsNotice: dns.problem }),
		...(suggestion && { suggestion: `${suggestion}.${domain}` }),
	};
}

export interface HostnameSuggestion {
	label: string;
	check: HostnameCheck;
}

/** Candidate names checked against exactly the same saved records as the typed name. */
export function hostnameSuggestions(
	inventory: Inventory,
	values: OnboardingValues,
	options: { planned?: string; dns?: HostnameOptions["dns"] } = {},
): HostnameSuggestion[] {
	if (!inventory.domain) return [];
	const base =
		(slug(values.name) || "device").slice(0, 59).replace(/-+$/, "") || "device";
	const current = values.label.trim().toLowerCase();
	return [...new Set([current, base, `${base}-2`, `${base}-3`])]
		.filter(
			(label) =>
				/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label) && label.length <= 63,
		)
		.map((label) => ({
			label,
			check: checkHostname(inventory, label, values.name, options.planned, {
				dns: options.dns,
			}),
		}));
}

export interface SavedScanSummary {
	count: number;
	network?: string;
}

/** Count and network recorded in the saved scan; no new discovery or inferred label. */
export function savedScanSummary(
	view: Pick<SetupRunView, "run" | "devices"> | null | undefined,
	inventory: Inventory,
): SavedScanSummary | undefined {
	if (!view) return;
	return {
		count: view.devices?.length ?? 0,
		network:
			view.run.scope.ranges.join(", ") ||
			inventory.network?.subnet ||
			undefined,
	};
}

/** One unrecorded saved-scan result with display-ready provenance. */
export interface SavedScanDevice extends SetupDevice {
	fresh?: boolean;
	seenAt: string;
	name: string;
	nameSource: string;
	likelyType: string;
	typeSource: string;
}

/** Defaults for a saved scan's own NAS product claim; the review still requires approval. */
export function savedScanProfile(device: SavedScanDevice): DeviceProfile {
	return device.says?.kind === "NAS" &&
		/\bsynology\b/i.test(device.says.product ?? "")
		? "synology"
		: "generic";
}

/** Unrecorded devices from a setup snapshot or a read-only LAN scan without a saved run. */
export function savedScanDevices(
	view: Partial<Pick<SetupRunView, "run" | "devices">> | null | undefined,
	inventory: Inventory,
): SavedScanDevice[] {
	const recorded = new Set(
		(inventory.hosts ?? []).flatMap((host) => [
			host.ip,
			...(host.aliasIps ?? []),
		]),
	);
	return (view?.devices ?? [])
		.filter((device) => !recorded.has(device.ip))
		.map((device) => ({
			...device,
			...(!view?.run && { fresh: true }),
			seenAt:
				device.seenAt ?? view?.run?.finishedAt ?? view?.run?.createdAt ?? "",
			name: device.knownAs ?? device.says?.product ?? "",
			nameSource: device.knownAs
				? device.ownName
					? "Name reported by the device; not confirmed"
					: view?.run
						? "Name in the saved scan"
						: "Name in this scan"
				: device.says?.product
					? "Product reported by the device; not confirmed"
					: "No name reported; enter one manually",
			likelyType: device.says?.kind ?? "Type not reported",
			typeSource: device.says?.kind
				? "Likely type reported by the device; not confirmed"
				: view?.run
					? "The saved scan did not report a likely type"
					: "No type reported",
		}));
}

/** Exact DNS and proxy changes a provider would need later; never applied here. */
export function routePreview(
	inventory: Inventory,
	fqdn: string | undefined,
	upstream: string,
	ip: string,
): Pick<OnboardingPreview, "dns" | "proxy"> {
	const net = inventory.network?.dns;
	const proxyService = (inventory.services ?? []).find((s) =>
		/proxy/i.test(s.category),
	);
	return {
		dns: fqdn
			? {
					provider: net?.provider || "Private DNS",
					server: net?.primary || "Not configured",
					record: `A ${fqdn} → ${net?.wildcardTarget || ip}`,
				}
			: undefined,
		proxy:
			fqdn && net?.wildcardTarget
				? {
						provider: proxyService?.name || "Reverse proxy",
						route: `${fqdn} → ${upstream}`,
					}
				: undefined,
	};
}
