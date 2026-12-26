import { type Provider, scheduleLabels } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";

type Inventory = KnowledgeArchive["inventory"];

/** Explicit device profile. Synology only changes defaults the user has not edited. */
export type DeviceProfile = "generic" | "synology";
export const profileDefaults: Record<
	DeviceProfile,
	{ port: string; scheme: "https" | "http"; role: string }
> = {
	generic: { port: "9443", scheme: "https", role: UNKNOWN_KIND },
	synology: { port: "5001", scheme: "https", role: "Synology NAS" },
};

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
	| {
			state: "taken";
			fqdn: string;
			owner: string;
			existing: string;
			suggestion?: string;
	  };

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

/** Who already answers for a name in the zone, from the saved inventory only. */
function nameOwner(
	inventory: Inventory,
	fqdn: string,
	label: string,
	planned?: string,
) {
	for (const s of inventory.services ?? [])
		if (s.domain?.toLowerCase() === fqdn || hostnameOf(s.url) === fqdn)
			return { owner: s.name, existing: s.ip };
	for (const h of inventory.hosts ?? [])
		if (
			h.id !== planned &&
			(h.id.toLowerCase() === label || hostnameOf(h.url) === fqdn)
		)
			return { owner: h.name, existing: h.ip };
}

/** Build the review for one device without contacting it or any provider. */
export function previewOnboarding(
	inventory: Inventory,
	values: OnboardingValues,
	options: {
		planned?: { id: string; role: string };
		profile?: DeviceProfile;
	} = {},
): OnboardingPreview {
	const { planned, profile = "generic" } = options;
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

	const hostname = checkHostname(inventory, values.label, name, planned?.id);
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

/** Check an optional zone name against saved services, host URLs and host IDs; suggest a free one. */
export function checkHostname(
	inventory: Inventory,
	rawLabel: string,
	name: string,
	skipHost?: string,
): HostnameCheck {
	const label = rawLabel.trim().toLowerCase();
	const domain = inventory.domain?.toLowerCase();
	if (!domain || !label) return { state: "none" };
	const fqdn = `${label}.${domain}`;
	const taken = nameOwner(inventory, fqdn, label, skipHost);
	if (!taken) return { state: "available", fqdn };
	const base = slug(name) || "device";
	const suggestion = [base, ...[2, 3, 4, 5].map((n) => `${base}-${n}`)]
		.filter((c) => c !== label && c.length <= 63)
		.find((c) => !nameOwner(inventory, `${c}.${domain}`, c, skipHost));
	return {
		state: "taken",
		fqdn,
		...taken,
		...(suggestion && { suggestion: `${suggestion}.${domain}` }),
	};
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
