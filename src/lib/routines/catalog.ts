import {
	type Driver,
	driverLabels,
	drivers,
	homeRoomsMissingId,
	nameDrivers,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
import { type CuratorJob, curatorJobs } from "#/lib/curator/types";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isBehindProxy } from "#/lib/kb/named-service";
import { isUnconfirmed } from "#/lib/kb/unconfirmed";
import { matchNasProviders } from "#/lib/match-providers";

/**
 * Built-in routines: deterministic checks over state Ancharr already holds.
 * They never contact a device or a provider and never call a model, so they
 * are cheap enough to run on a cadence and work without an AI key. AI reads
 * their findings instead of re-deriving the same facts from raw data.
 */

export const severities = ["critical", "warning", "info"] as const;
export type Severity = (typeof severities)[number];

export const routineIds = [
	"connection-health",
	"stale-checks",
	"storage-capacity",
	"stalled-downloads",
	"inventory-hygiene",
	"inventory-drift",
	"pending-approvals",
	...curatorJobs,
] as const;
export type RoutineId = (typeof routineIds)[number];

export interface FindingSubject {
	type: "provider" | "item" | "host" | "service" | "fact" | "approval";
	id: string;
	name: string;
}

export interface Finding {
	/** Stable identity: the same problem keeps one row across runs. */
	fingerprint: string;
	routine: RoutineId | "custom";
	severity: Severity;
	title: string;
	detail: string;
	subject: FindingSubject;
	/** Where the evidence came from, shown beside the finding. */
	source: string;
	/** A ready question for Hub AI about this finding. */
	ask: string;
}

export interface PendingApproval {
	id: string;
	action: string;
	target: string;
	expiresAt: string;
}

/**
 * Leave out the findings that name a waiting proposal. What one agent asked for is for the
 * administrators who decide it, not for members or other agents.
 */
export function withoutProposals<T extends Pick<Finding, "fingerprint">>(
	findings: readonly T[],
): T[] {
	return findings.filter(
		({ fingerprint }) => !fingerprint.startsWith("pending-approvals:approval:"),
	);
}

/** Everything a built-in routine may look at. Nothing in it reaches the network. */
export interface HubState {
	now: Date;
	archive: KnowledgeArchive;
	providers: Provider[];
	approvals: PendingApproval[];
	/** Fixed text saying why knowledge is not open. The archive is then empty and proves nothing. */
	knowledgeProblem?: string;
	/** Connections ("provider:<id>") and items ("item:<id>") an open network finding explains. */
	covered?: ReadonlySet<string>;
	/** IDs of devices and services no person confirmed. A finding never repeats their wording. */
	unconfirmed?: ReadonlySet<string>;
	/** IDs of connections an assistant named. A title quotes such a name. */
	namedByAssistant?: ReadonlySet<string>;
}

export interface RoutineOptions {
	storageWarnPercent: number;
	storageCriticalPercent: number;
}

export const defaultRoutineOptions: RoutineOptions = {
	storageWarnPercent: 85,
	storageCriticalPercent: 95,
};

/** Days before its end that a connection's certificate is reported, when nothing has renewed it. */
export const certificateWarnDays = { unrenewed: 21, renewed: 7 } as const;

export interface RoutineDef {
	id: RoutineId;
	title: string;
	description: string;
	category: "health" | "storage" | "media" | "hygiene" | "governance";
	/** Cadence in minutes when an admin has not chosen one. */
	defaultIntervalMinutes: number;
	evaluate(state: HubState, options: RoutineOptions): Finding[];
}

const failing =
	/\b(down|offline|exited|dead|unhealthy|failed|failing|error|errored|degraded|crash(?:ed)?|critical|stopped|unreachable)\b/i;
const degraded = /\b(warning|warn|paused|stalled|restarting|unknown)\b/i;
/** Transfer or request states the stalled-downloads routine reports. */
export const stuck = /\b(stalled|failed|error|warning|blocked)\b/i;
const statusKinds = new Set<ReadingItem["kind"]>([
	"service",
	"container",
	"device",
	"drive",
	"dns",
	"route",
]);

function finding(
	routine: Finding["routine"],
	code: string,
	subject: FindingSubject,
	rest: Omit<Finding, "fingerprint" | "routine" | "subject">,
): Finding {
	return {
		fingerprint: `${routine}:${subject.type}:${subject.id}:${code}`,
		routine,
		subject,
		...rest,
	};
}

/** A connection in the owner's own question: fixed words and its address, whoever named it. */
function connectionAt({ driver, baseUrl }: Provider): string {
	return `the ${driverLabels[driver]} at ${new URL(baseUrl).host}`;
}

/** A connection's name in a title. */
function titleOf(
	{ id, name }: Provider,
	namedByAssistant?: ReadonlySet<string>,
): string {
	return namedByAssistant?.has(id) ? `“${name}”` : name;
}

function readingSource(provider: Provider): string {
	const at = provider.reading?.checkedAt;
	return at ? `${provider.name} check at ${at}` : provider.name;
}

function minutesSince(iso: string, now: Date): number {
	return (now.getTime() - Date.parse(iso)) / 60_000;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function ago(minutes: number): string {
	if (minutes < 90) return plural(Math.max(1, Math.round(minutes)), "minute");
	if (minutes < 48 * 60) return plural(Math.round(minutes / 60), "hour");
	return plural(Math.round(minutes / 1440), "day");
}

function itemSubject(item: ReadingItem): FindingSubject {
	return { type: "item", id: item.id, name: item.name };
}

/** Three or more failed checks at one address are one problem, not one for each connection. */
function failingTogether(
	providers: readonly Provider[],
	covered?: ReadonlySet<string>,
): Map<string, Provider[]> {
	const groups = new Map<string, Provider[]>();
	for (const provider of providers) {
		if (
			provider.reading?.ok !== false ||
			covered?.has(`provider:${provider.id}`)
		)
			continue;
		if (!URL.canParse(provider.baseUrl)) continue;
		const { hostname } = new URL(provider.baseUrl);
		groups.set(hostname, [...(groups.get(hostname) ?? []), provider]);
	}
	return new Map([...groups].filter(([, group]) => group.length >= 3));
}

const connectionHealth: RoutineDef = {
	id: "connection-health",
	title: "Connection health",
	description:
		"Flags connections whose last check failed and services, containers, devices or drives reported as down or degraded.",
	category: "health",
	defaultIntervalMinutes: 15,
	evaluate({ providers, covered, namedByAssistant }) {
		const out: Finding[] = [];
		const together = failingTogether(providers, covered);
		for (const [address, group] of together)
			out.push(
				finding(
					"connection-health",
					"address-failed",
					{ type: "host", id: address, name: address },
					{
						severity: "critical",
						title: `${group.length} connections at ${address} fail`,
						detail: `${group.map(({ name }) => name).join(", ")}. They share one address, so look at the device first.`,
						source: group.map(readingSource).join("; "),
						ask: `All my connections at ${address} fail at once. What should I check first?`,
					},
				),
			);
		const grouped = new Set([...together.values()].flat());
		for (const provider of providers) {
			const reading = provider.reading;
			if (!reading) continue;
			if (grouped.has(provider) || covered?.has(`provider:${provider.id}`))
				continue;
			const subject = {
				type: "provider" as const,
				id: provider.id,
				name: provider.name,
			};
			if (!reading.ok) {
				out.push(
					finding("connection-health", "check-failed", subject, {
						severity: "critical",
						title: `${titleOf(provider, namedByAssistant)} check failed`,
						detail: reading.detail || "The last check did not succeed.",
						source: readingSource(provider),
						ask: `Why might the check of ${connectionAt(provider)} be failing, and what should I look at first?`,
					}),
				);
				continue;
			}
			for (const item of reading.items) {
				if (!statusKinds.has(item.kind) || covered?.has(`item:${item.id}`))
					continue;
				// A container that did its work and ended without an error is not down.
				if (
					item.kind === "container" &&
					/\bexited \(0\)/i.test(`${item.status} ${item.detail ?? ""}`)
				)
					continue;
				const bad = failing.test(item.status);
				if (!bad && !degraded.test(item.status)) continue;
				out.push(
					finding("connection-health", "item-status", itemSubject(item), {
						severity: bad ? "critical" : "warning",
						title: `${item.name} is ${item.status.toLowerCase()}`,
						detail: [item.detail, `Reported by ${provider.name}`]
							.filter(Boolean)
							.join(" · "),
						source: readingSource(provider),
						ask: `${item.name} (${item.kind}) reports "${item.status}" on ${connectionAt(provider)}. What does that usually mean and how do I fix it?`,
					}),
				);
			}
		}
		return out;
	},
};

const staleChecks: RoutineDef = {
	id: "stale-checks",
	title: "Stale checks",
	description:
		"Finds connections that were never checked or whose readings are older than their schedule allows.",
	category: "health",
	defaultIntervalMinutes: 60,
	evaluate({ providers, now, namedByAssistant }) {
		const out: Finding[] = [];
		for (const provider of providers) {
			const title = titleOf(provider, namedByAssistant);
			const subject = {
				type: "provider" as const,
				id: provider.id,
				name: provider.name,
			};
			const at = provider.reading?.checkedAt;
			if (!at) {
				out.push(
					finding("stale-checks", "never-checked", subject, {
						severity: "info",
						title: `${title} has never been checked`,
						detail: "Run a check so Ancharr has a reading to work from.",
						source: provider.name,
						ask: `How should I set up checks for ${connectionAt(provider)}?`,
					}),
				);
				continue;
			}
			const age = minutesSince(at, now);
			const interval = provider.schedule?.intervalMinutes;
			// After a failed check the next one waits longer. Connection health tells of the failure.
			if (interval && provider.reading?.ok && age > interval * 2 + 5) {
				out.push(
					finding("stale-checks", "overdue", subject, {
						severity: "warning",
						title: `${title} readings are ${ago(age)} old`,
						detail: `Automatic checks are set for every ${ago(interval)}, but none has landed since.`,
						source: readingSource(provider),
						ask: `Automatic checks for ${connectionAt(provider)} stopped landing. What could cause that?`,
					}),
				);
			} else if (!interval && age > 24 * 60) {
				out.push(
					finding("stale-checks", "no-schedule", subject, {
						severity: "info",
						title: `${title} was last checked ${ago(age)} ago`,
						detail: nameDrivers.has(provider.driver)
							? "Automatic checks are off for this connection, so Ancharr no longer knows the names of your devices from it. Turn them on under Connections."
							: "Automatic checks are off for this connection.",
						source: readingSource(provider),
						ask: `Should I turn on automatic checks for ${connectionAt(provider)}, and how often?`,
					}),
				);
			}
		}
		return out;
	},
};

const storageCapacity: RoutineDef = {
	id: "storage-capacity",
	title: "Storage capacity",
	description:
		"Warns when a NAS volume or storage pool crosses the capacity thresholds.",
	category: "storage",
	defaultIntervalMinutes: 60,
	evaluate({ providers }, options) {
		const out: Finding[] = [];
		for (const provider of providers) {
			if (!provider.reading?.ok) continue;
			for (const item of provider.reading.items) {
				if (item.kind !== "drive" || item.progress === undefined) continue;
				if (item.labels?.type === "drive") continue;
				const used = item.progress;
				if (used < options.storageWarnPercent) continue;
				const critical = used >= options.storageCriticalPercent;
				out.push(
					finding("storage-capacity", "usage", itemSubject(item), {
						severity: critical ? "critical" : "warning",
						title: `${item.name} is ${used}% full`,
						detail: `Threshold ${critical ? options.storageCriticalPercent : options.storageWarnPercent}% · ${provider.name}`,
						source: readingSource(provider),
						ask: `${item.name} on ${connectionAt(provider)} is ${used}% full. What is safe to clean up or move, and how long until it fills?`,
					}),
				);
			}
		}
		return out;
	},
};

const stalledDownloads: RoutineDef = {
	id: "stalled-downloads",
	title: "Stalled downloads",
	description:
		"Spots transfers and requests that report stalled, failed or warning states.",
	category: "media",
	defaultIntervalMinutes: 15,
	evaluate({ providers }) {
		const out: Finding[] = [];
		for (const provider of providers) {
			if (!provider.reading?.ok) continue;
			for (const item of provider.reading.items) {
				if (item.kind !== "transfer" && item.kind !== "request") continue;
				if (!stuck.test(item.status)) continue;
				out.push(
					finding("stalled-downloads", "stuck", itemSubject(item), {
						severity: "warning",
						title: `${item.name} is ${item.status.toLowerCase()}`,
						detail: [
							item.progress !== undefined ? `${item.progress}% done` : "",
							provider.name,
						]
							.filter(Boolean)
							.join(" · "),
						source: readingSource(provider),
						ask: `The download "${item.name}" in ${connectionAt(provider)} is ${item.status}. What are the usual causes?`,
					}),
				);
			}
		}
		return out;
	},
};

const inventoryHygiene: RoutineDef = {
	id: "inventory-hygiene",
	title: "Inventory hygiene",
	description:
		"Keeps the knowledge base clean: duplicate addresses and names, services on unknown hosts and unverified facts.",
	category: "hygiene",
	defaultIntervalMinutes: 360,
	evaluate({ archive, knowledgeProblem, unconfirmed }) {
		const named = ({ id, name }: { id: string; name: string }) =>
			unconfirmed?.has(id) ? id : name;
		const out: Finding[] = [];
		if (knowledgeProblem)
			return [
				finding(
					"inventory-hygiene",
					"unavailable",
					{ type: "fact", id: "knowledge-base", name: "Knowledge base" },
					{
						severity: "warning",
						title: "Knowledge is not available",
						detail: knowledgeProblem,
						source: "Knowledge base",
						ask: "Why is my knowledge base not available, and what should I do?",
					},
				),
			];
		const hosts = archive.inventory.hosts ?? [];
		const services = archive.inventory.services ?? [];
		const byIp = new Map<string, string[]>();
		for (const host of hosts) {
			for (const ip of new Set([host.ip, ...(host.aliasIps ?? [])])) {
				byIp.set(ip, [...(byIp.get(ip) ?? []), named(host)]);
			}
		}
		for (const [ip, names] of byIp) {
			if (names.length < 2) continue;
			out.push(
				finding(
					"inventory-hygiene",
					"duplicate-ip",
					{ type: "host", id: ip, name: ip },
					{
						severity: "warning",
						title: `${ip} is recorded on ${names.length} hosts`,
						detail: names.join(", "),
						source: "Knowledge base hosts",
						ask: `${names.join(" and ")} share ${ip} in my inventory. Which record is right and how do I fix it?`,
					},
				),
			);
		}
		const hostIds = new Set(hosts.map((host) => host.id));
		const byDomain = new Map<string, string[]>();
		const byAddress = new Map<string, string[]>();
		for (const service of services) {
			const name = named(service);
			if (service.host && !hostIds.has(service.host)) {
				out.push(
					finding(
						"inventory-hygiene",
						"unknown-host",
						{ type: "service", id: service.id, name },
						{
							severity: "warning",
							title: `${name} points at an unknown host`,
							detail: `Host "${service.host}" is not in the inventory.`,
							source: "Knowledge base services",
							ask: `My inventory lists ${name} on host "${service.host}", which isn't recorded. How should I fix the record?`,
						},
					),
				);
			}
			if (service.domain) {
				const key = service.domain.toLowerCase();
				byDomain.set(key, [...(byDomain.get(key) ?? []), name]);
			}
			// Several names can share a proxy's address.
			if (isBehindProxy(service)) continue;
			const address = `${service.ip}:${service.port}`;
			byAddress.set(address, [...(byAddress.get(address) ?? []), name]);
		}
		for (const [domain, names] of byDomain) {
			if (names.length < 2) continue;
			out.push(
				finding(
					"inventory-hygiene",
					"duplicate-domain",
					{ type: "service", id: domain, name: domain },
					{
						severity: "warning",
						title: `${domain} is claimed by ${names.length} services`,
						detail: names.join(", "),
						source: "Knowledge base services",
						ask: `${names.join(" and ")} both use ${domain}. Which one should keep it?`,
					},
				),
			);
		}
		for (const [address, names] of byAddress) {
			if (names.length < 2) continue;
			out.push(
				finding(
					"inventory-hygiene",
					"duplicate-address",
					{ type: "service", id: address, name: address },
					{
						severity: "info",
						title: `${names.length} services share ${address}`,
						detail: names.join(", "),
						source: "Knowledge base services",
						ask: `${names.join(" and ")} are recorded on the same address ${address}. Is that intended?`,
					},
				),
			);
		}
		const unverified = archive.facts.filter(
			(fact) => fact.confidence === "inferred",
		);
		if (unverified.length) {
			out.push(
				finding(
					"inventory-hygiene",
					"unverified-facts",
					{ type: "fact", id: "inferred", name: "Unverified facts" },
					{
						severity: "info",
						title: `${plural(unverified.length, "fact")} still marked inferred`,
						// Their titles are not repeated here: nobody has confirmed what they say.
						detail: "Open Knowledge to confirm or delete them.",
						source: "Knowledge base facts",
						ask: "Help me verify the inferred facts in my knowledge base, one at a time.",
					},
				),
			);
		}
		return out;
	},
};

const inventoryDrift: RoutineDef = {
	id: "inventory-drift",
	title: "Inventory drift",
	description:
		"Compares recorded containers with what the Docker connection reports, both ways.",
	category: "hygiene",
	defaultIntervalMinutes: 360,
	evaluate({ archive, providers, unconfirmed }) {
		const docker = providers.filter(
			(provider) => provider.driver === "docker" && provider.reading?.ok,
		);
		if (!docker.length) return [];
		const seen = new Map<string, Provider>();
		for (const provider of docker) {
			for (const item of provider.reading?.items ?? []) {
				if (item.kind === "container")
					seen.set(item.name.replace(/^\//, "").toLowerCase(), provider);
			}
		}
		const out: Finding[] = [];
		const recorded = new Set<string>();
		const missing: string[] = [];
		for (const service of archive.inventory.services ?? []) {
			if (!service.container) continue;
			const name = service.container.toLowerCase();
			recorded.add(name);
			if (!seen.has(name))
				missing.push(
					unconfirmed?.has(service.id) ? service.id : service.container,
				);
		}
		if (missing.length) {
			// A Docker connection that reports none of the recorded containers most
			// likely watches another host, so that is a note rather than a warning.
			const overlap = recorded.size > missing.length;
			out.push(
				finding(
					"inventory-drift",
					"missing-containers",
					{
						type: "service",
						id: "docker-missing",
						name: "Recorded containers",
					},
					{
						severity: overlap ? "warning" : "info",
						title: overlap
							? `${plural(missing.length, "recorded container")} not reported by Docker`
							: "Docker reports none of the recorded containers",
						detail:
							missing.slice(0, 8).join(", ") + (missing.length > 8 ? " …" : ""),
						source: docker.map(readingSource).join("; "),
						ask: overlap
							? `My inventory lists these containers but Docker doesn't report them: ${missing.slice(0, 8).join(", ")}. Were they renamed, stopped or removed?`
							: "My Docker connection reports none of the containers in my inventory. Is it watching a different host, and how should I connect the others?",
					},
				),
			);
		}
		const extra = [...seen.keys()].filter((name) => !recorded.has(name));
		if (extra.length) {
			out.push(
				finding(
					"inventory-drift",
					"unrecorded-containers",
					{ type: "service", id: "docker", name: "Docker" },
					{
						severity: "info",
						title: `${plural(extra.length, "container")} not in the inventory`,
						detail: extra.slice(0, 8).join(", "),
						source: docker.map(readingSource).join("; "),
						ask: `These containers run but aren't in my inventory: ${extra.slice(0, 8).join(", ")}. Which ones should I record as services?`,
					},
				),
			);
		}
		return out;
	},
};

const pendingApprovals: RoutineDef = {
	id: "pending-approvals",
	title: "Pending approvals",
	description:
		"Surfaces proposed changes from Hub AI and agents that are waiting for you.",
	category: "governance",
	defaultIntervalMinutes: 15,
	evaluate({ approvals, now }) {
		return approvals.map((approval) => {
			const left = (Date.parse(approval.expiresAt) - now.getTime()) / 60_000;
			return finding(
				"pending-approvals",
				"waiting",
				{ type: "approval", id: approval.id, name: approval.target },
				{
					severity: left < 2 ? "warning" : "info",
					title: `${approval.action.replaceAll("_", " ")} waits for approval`,
					detail: `${approval.target} · expires in ${ago(Math.max(0, left))}`,
					source: "Action journal",
					ask: `Explain the pending ${approval.action} proposal (${approval.id.slice(0, 8)}) and what approving it changes.`,
				},
			);
		});
	},
};

export const builtinRoutines: readonly RoutineDef[] = [
	connectionHealth,
	staleChecks,
	storageCapacity,
	stalledDownloads,
	inventoryHygiene,
	inventoryDrift,
	pendingApprovals,
];

/**
 * Routines that look at the network or maintain the knowledge base. The curator runs them in the
 * background, only inside the ranges the owner allowed in setup.
 */
export const curatorRoutines: readonly (Omit<RoutineDef, "id" | "evaluate"> & {
	id: CuratorJob;
})[] = [
	{
		id: "device-check",
		title: "Device check",
		description:
			"Looks at your recorded devices and services, asks the ones that are always on for a sign of life every 10 minutes, and follows routes, certificates, storage growth and backups. Where a service reports when its last backup succeeded, a late or failed one is reported. A date that is not known is never called fine.",
		category: "health",
		defaultIntervalMinutes: 60,
	},
	{
		id: "network-scan",
		title: "Network scan",
		description:
			"Scans the ranges you allowed in setup, at the pace you chose, for new and moved devices.",
		category: "health",
		defaultIntervalMinutes: 1440,
	},
	{
		id: "knowledge-upkeep",
		title: "Knowledge upkeep",
		description:
			"Keeps the network overview page current, finds duplicate records and asks again about expired changes.",
		category: "hygiene",
		defaultIntervalMinutes: 1440,
	},
];

export function findRoutine(id: string): RoutineDef | undefined {
	return builtinRoutines.find((routine) => routine.id === id);
}

/* Custom checks: admin-defined rules over the latest readings. */

export const checkFields = ["status", "detail", "progress", "label"] as const;
export const checkOps = [
	"equals",
	"not-equals",
	"contains",
	"not-contains",
	"above",
	"below",
] as const;
export const readingKinds = [
	"stream",
	"transfer",
	"request",
	"service",
	"container",
	"device",
	"drive",
	"dns",
	"route",
	"scene",
	"room",
	"missing",
	"upcoming",
	"library",
	"activity",
] as const satisfies readonly ReadingItem["kind"][];

export interface CustomCheck {
	id: string;
	title: string;
	severity: Severity;
	enabled: boolean;
	match: {
		driver?: Driver;
		providerId?: string;
		kind?: ReadingItem["kind"];
		/** Case-insensitive substring of the item name. */
		name?: string;
	};
	when: {
		field: (typeof checkFields)[number];
		/** Label key when field is "label". */
		label?: string;
		op: (typeof checkOps)[number];
		value: string;
	};
}

export const knownDrivers: readonly Driver[] = drivers;

function fieldValue(item: ReadingItem, check: CustomCheck): string | undefined {
	switch (check.when.field) {
		case "status":
			return item.status;
		case "detail":
			return item.detail;
		case "progress":
			return item.progress === undefined ? undefined : String(item.progress);
		case "label":
			return check.when.label ? item.labels?.[check.when.label] : undefined;
	}
}

function matches(actual: string | undefined, check: CustomCheck): boolean {
	if (actual === undefined) return false;
	const { op, value } = check.when;
	const a = actual.toLowerCase();
	const v = value.toLowerCase();
	switch (op) {
		case "equals":
			return a === v;
		case "not-equals":
			return a !== v;
		case "contains":
			return a.includes(v);
		case "not-contains":
			return !a.includes(v);
		case "above":
		case "below": {
			const x = Number.parseFloat(actual);
			const y = Number.parseFloat(value);
			if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
			return op === "above" ? x > y : x < y;
		}
	}
}

/** How the ID of every check an assistant proposed or made starts. */
export const AGENT_CHECK = "agent-";

export function describeCheck(check: CustomCheck): string {
	const field =
		check.when.field === "label"
			? `label "${check.when.label}"`
			: check.when.field;
	return `${field} ${check.when.op.replace("-", " ")} "${check.when.value}"`;
}

export function evaluateCustomCheck(
	check: CustomCheck,
	state: Pick<HubState, "providers">,
): Finding[] {
	if (!check.enabled) return [];
	const out: Finding[] = [];
	const name = check.match.name?.toLowerCase();
	// An assistant's wording is quoted for the owner and never put in the owner's mouth.
	const own = !check.id.startsWith(AGENT_CHECK);
	for (const provider of state.providers) {
		if (check.match.providerId && provider.id !== check.match.providerId)
			continue;
		if (check.match.driver && provider.driver !== check.match.driver) continue;
		if (!provider.reading?.ok) continue;
		for (const item of provider.reading.items) {
			// It stands for rooms that could not be read, and is none.
			if (item.id === homeRoomsMissingId) continue;
			// Library totals and history came later: a check without a kind keeps its meaning.
			if (item.kind !== (check.match.kind ?? item.kind)) continue;
			if (["library", "activity"].includes(item.kind) && !check.match.kind)
				continue;
			if (name && !item.name.toLowerCase().includes(name)) continue;
			if (!matches(fieldValue(item, check), check)) continue;
			out.push({
				fingerprint: `custom:${check.id}:${item.id}`,
				routine: "custom",
				severity: check.severity,
				title: own
					? `${check.title}: ${item.name}`
					: `“${check.title}” (named by an assistant): ${item.name}`,
				detail: `${describeCheck(check)} · ${provider.name}`,
				subject: itemSubject(item),
				source: readingSource(provider),
				ask: own
					? `My custom check "${check.title}" flagged ${item.name} on ${connectionAt(provider)} (${describeCheck(check)}). What should I do?`
					: `A custom check flagged ${item.name} on ${connectionAt(provider)}. What should I do?`,
			});
		}
	}
	return out;
}

/* Briefing: the deterministic home summary, with or without a model. */

export interface Briefing {
	/** "unchecked": something could not be checked and no problem is known, so no health claim. */
	status: "clear" | "attention" | "critical" | "unchecked";
	headline: string;
	counts: Record<Severity, number>;
	findings: Finding[];
	/** Unhealthy storage that no open finding tells of. */
	storage?: string[];
	/** Enabled checks without a current result, and why. "All clear" is only said when it is empty. */
	notChecked?: NotChecked[];
}

export interface NotChecked {
	id: string;
	title: string;
	why: string;
}

const rank: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

export function sortFindings<T extends Pick<Finding, "severity" | "title">>(
	findings: T[],
): T[] {
	return [...findings].sort(
		(a, b) =>
			rank[a.severity] - rank[b.severity] || a.title.localeCompare(b.title),
	);
}

/** One pool, volume or drive that a saved NAS reading or the inventory calls unhealthy. */
export interface StorageProblem {
	text: string;
	/** Its redundancy is reduced, not merely something to look at. */
	degraded: boolean;
	/** Only the inventory says so, and it may be behind. */
	recorded: boolean;
	/** Whether this finding already tells of it. */
	toldBy?: (finding: Finding) => boolean;
}

const lessRedundant = /degraded|\b(?:repairing|rebuilding|recovering)\b/i;
const brokenStorage =
	/degraded|\b(?:repairing|rebuilding|recovering)\b|removed|missing|failed|\bfailing\b|predictive failure|offline|\bfault|critical|unhealthy|crash|unavail|suspended|disconnect|\bhealth warning\b|^\s*(?:warning|error)\s*$/i;
/** "no failed disks" and "not degraded" are good news. */
const negated = /\b(?:no|not|without|never)\s+[\w-]+/gi;
/** Whether words about a drive, a volume or a device say that something is wrong with it. */
export const saysTrouble = (state = ""): boolean =>
	brokenStorage.test(state.replace(negated, ""));

/**
 * Roles that denote a storage device even before pools or bays are recorded. People type a role in
 * their own words, so this is the whole list: NAS, storage, the usual NAS systems, file server and
 * backup server or target. A switch for storage traffic holds none.
 */
const storageRole =
	/\b(?:nas|storage(?! (?:switch|router|network))|(?:true|free)nas|unraid|synology|qnap|openmediavault|omv|file[ -]?server|backup[ -](?:server|target))\b/i;

/** Use the same role rules when filtering devices without any live evidence. */
export const isStorageRole = (role: string) =>
	storageRole.test(role.replace(negated, ""));

type Host = NonNullable<KnowledgeArchive["inventory"]["hosts"]>[number];

/** A device that holds storage: recorded drives or volumes, a role that says so, or a NAS connection. */
export const isStorageHost = (
	host: Host,
	providers: readonly Provider[] = [],
): boolean =>
	Boolean(host.drives?.length || host.volumes?.length) ||
	isStorageRole(host.role) ||
	matchNasProviders(host, providers).length > 0;

/** Storage that is not whole, from saved state alone, whatever ran or was turned off. */
export function storageProblems(
	providers: readonly Provider[],
	{ inventory }: KnowledgeArchive,
): StorageProblem[] {
	return [
		...providers.flatMap((provider) => {
			const { reading } = provider;
			return (reading?.ok ? reading.items : [])
				.filter(({ kind, status }) => kind === "drive" && saysTrouble(status))
				.map(({ id, name, status }) => ({
					text: `${name}: ${status.toLowerCase()} · ${connectionAt(provider)}, check at ${reading?.checkedAt}`,
					degraded: lessRedundant.test(status.replace(negated, "")),
					recorded: false,
					toldBy: ({ fingerprint, source }: Finding) =>
						fingerprint === `connection-health:item:${id}:item-status` &&
						source.startsWith(`${provider.name} check at `),
				}));
		}),
		...(inventory.hosts ?? []).flatMap((host) => {
			const states = [
				...(host.volumes ?? []).map(({ state }) => state),
				...(host.drives ?? []).map(({ status }) => status),
				...(isStorageHost(host, providers) ? [host.status] : []),
			].flatMap((state) => {
				const trimmed = state?.trim();
				const said = trimmed?.replace(negated, "") ?? "";
				return trimmed && saysTrouble(trimmed)
					? [{ state: trimmed, said }]
					: [];
			});
			if (!states.length) return [];
			// Nobody confirmed the wording of an unconfirmed record, so it is not repeated.
			const as = isUnconfirmed(host)
				? "with a problem"
				: `as “${[...new Set(states.map(({ state }) => state))].join("”, “")}”`;
			return {
				text: `Storage on ${isUnconfirmed(host) ? host.id : host.name} is recorded ${as}. If that is solved, update the device.`,
				degraded: states.some(({ said }) => lessRedundant.test(said)),
				recorded: true,
			};
		}),
	];
}

/**
 * "All clear" only when nothing at all is open: no finding, not even a note, no `storage` problem,
 * nothing `waiting` for a decision, and no enabled check without a current result.
 */
export function composeBriefing(
	findings: Finding[],
	storage: readonly StorageProblem[] = [],
	notChecked: NotChecked[] = [],
	/** Proposals and questions that wait for a person. */
	waiting = 0,
): Briefing {
	const reduced = storage.filter(({ degraded }) => degraded);
	const trouble =
		storage.length > 0 &&
		(!reduced.length
			? "storage needs attention"
			: reduced.every(({ recorded }) => recorded)
				? "storage is recorded as degraded"
				: "storage is degraded");
	const counts = { critical: 0, warning: 0, info: 0 };
	for (const item of findings) counts[item.severity]++;
	const found = !!(counts.critical || counts.warning);
	// A note about a proposal that waits is that proposal, not one more thing.
	const notes = waiting
		? findings.filter(
				({ severity, routine }) =>
					severity === "info" && routine !== "pending-approvals",
			).length
		: counts.info;
	const status = counts.critical
		? "critical"
		: found || trouble || waiting
			? "attention"
			: notChecked.length
				? "unchecked"
				: notes
					? "attention"
					: "clear";
	const said = [
		found &&
			`${[
				counts.critical && `${counts.critical} critical`,
				counts.warning && plural(counts.warning, "warning"),
			]
				.filter(Boolean)
				.join(" · ")} need attention`,
		trouble && (found ? trouble : `S${trouble.slice(1)}`),
		waiting &&
			`${plural(waiting, "decision")} ${waiting === 1 ? "waits" : "wait"} for you`,
		!found && !trouble && notes && `${plural(notes, "note")} to read`,
	].filter(Boolean);
	const gaps =
		notChecked.length &&
		`${plural(notChecked.length, "check")} ${notChecked.length === 1 ? "has" : "have"} no current result`;
	// Beside a problem nobody reads health into the headline, and `notChecked` still lists them.
	const headline = said.length
		? [...said, !found && !trouble && gaps].filter(Boolean).join(" · ")
		: gaps
			? `No problems found, but ${gaps}`
			: "All clear";
	return {
		status,
		headline,
		counts,
		notChecked,
		findings: sortFindings(findings),
		// A finding about the same pool already says it.
		storage: storage
			.filter(({ toldBy }) => !toldBy || !findings.some(toldBy))
			.map(({ text }) => text),
	};
}

export interface RoutinePrerequisite {
	/** Short human-readable requirement, e.g. "Home Assistant connection" or "Docker connector". */
	label: string;
	/** Whether the prerequisite is currently satisfied by saved state. */
	available: boolean;
	/** Why it is satisfied or unavailable. */
	detail: string;
	/** Integration drivers that satisfy this prerequisite, when applicable. */
	drivers?: readonly Driver[];
}

const storageDrivers: readonly Driver[] = ["synology", "ugreen"];
const downloadDrivers: readonly Driver[] = [
	"sabnzbd",
	"nzbget",
	"qbittorrent",
	"radarr",
	"sonarr",
	"lidarr",
	"overseerr",
];

function hasOkReading(
	providers: readonly Provider[],
	predicate: (provider: Provider) => boolean,
): boolean {
	return providers.some(
		(provider) => provider.reading?.ok === true && predicate(provider),
	);
}

/**
 * Deterministic prerequisite check for built-in and curator routines.
 * Returns `undefined` for routines that depend only on local Ancharr state (no external integration,
 * AI provider, or smart-home hub required).
 */
export function routinePrerequisite(
	id: RoutineId | "custom",
	providers: readonly Provider[],
	options: { approvedRanges?: number } = {},
): RoutinePrerequisite | undefined {
	switch (id) {
		case "inventory-hygiene":
		case "pending-approvals":
		case "knowledge-upkeep":
		case "custom":
			return undefined;
		case "connection-health":
		case "stale-checks":
			return providers.length > 0
				? {
						label: "Saved connections",
						available: true,
						detail: `Checks ${plural(providers.length, "saved connection")}.`,
					}
				: {
						label: "At least one connection",
						available: false,
						detail:
							"Add at least one integration under Connections to monitor connection health and freshness.",
					};
		case "storage-capacity": {
			const hasDriver = providers.some((p) =>
				storageDrivers.includes(p.driver),
			);
			const ok = hasOkReading(
				providers,
				(p) =>
					storageDrivers.includes(p.driver) ||
					(p.reading?.items.some((item) => item.kind === "drive") ?? false),
			);
			return {
				label: "Storage connection (Synology or UGREEN)",
				available: ok,
				detail: ok
					? "Uses saved storage volume readings."
					: hasDriver
						? "Storage connection has no current reading. Refresh it under Connections first."
						: "Connect a Synology or UGREEN NAS under Connections to monitor storage capacity.",
				drivers: storageDrivers,
			};
		}
		case "stalled-downloads": {
			const hasDriver = providers.some((p) =>
				downloadDrivers.includes(p.driver),
			);
			const ok = hasOkReading(
				providers,
				(p) =>
					downloadDrivers.includes(p.driver) ||
					(p.reading?.items.some(
						(item) => item.kind === "transfer" || item.kind === "request",
					) ??
						false),
			);
			return {
				label: "Download or request client",
				available: ok,
				detail: ok
					? "Uses saved transfer and media request readings."
					: hasDriver
						? "Download or request connection has no current reading. Refresh it under Connections first."
						: "Connect SABnzbd, NZBGet, qBittorrent, Overseerr, or an *arr app under Connections.",
				drivers: downloadDrivers,
			};
		}
		case "inventory-drift": {
			const hasDocker = providers.some((p) => p.driver === "docker");
			const ok = hasOkReading(providers, (p) => p.driver === "docker");
			return {
				label: "Docker connector",
				available: ok,
				detail: ok
					? "Compares recorded services against saved Docker container readings."
					: hasDocker
						? "Docker connector has no current reading. Refresh Docker under Connections first."
						: "Connect Docker under Connections to compare running containers with your inventory.",
				drivers: ["docker"],
			};
		}
		case "device-check":
		case "network-scan": {
			const ranges = options.approvedRanges ?? 0;
			return ranges > 0
				? {
						label: "Approved network range",
						available: true,
						detail: `Runs only inside ${plural(ranges, "approved network range")}.`,
					}
				: {
						label: "Approved network range",
						available: false,
						detail:
							"Approve a network range in setup before Ancharr looks at your network.",
					};
		}
	}
}

/**
 * Deterministic prerequisite check for one custom reading check.
 * Fails closed whenever the required integration (such as Home Assistant or Docker)
 * is missing or has no healthy reading.
 */
export function customCheckPrerequisite(
	check: Pick<CustomCheck, "match">,
	providers: readonly Provider[],
): RoutinePrerequisite {
	// A room nobody could read is not a room without a problem.
	const refused =
		check.match.kind === "room" &&
		providers.find(
			({ id, driver, reading }) =>
				(!check.match.providerId || id === check.match.providerId) &&
				(!check.match.driver || driver === check.match.driver) &&
				reading?.ok === true &&
				reading.items.some((item) => item.id === homeRoomsMissingId),
		);
	if (refused)
		return {
			label: refused.name,
			available: false,
			detail: `Home Assistant refused the request for rooms in the last check of ${refused.name}. Refresh it under Connections before running this check.`,
			drivers: [refused.driver],
		};
	if (check.match.providerId) {
		const target = providers.find((p) => p.id === check.match.providerId);
		if (!target) {
			return {
				label: "Selected connection",
				available: false,
				detail:
					"The connection this check targets is no longer saved. Edit the check or reconnect it under Connections.",
			};
		}
		if (target.reading?.ok !== true) {
			return {
				label: target.name,
				available: false,
				detail: target.reading
					? `${target.name}'s last check failed. Refresh it under Connections before running this check.`
					: `${target.name} has not been checked yet. Run a check under Connections first.`,
				drivers: [target.driver],
			};
		}
		return {
			label: target.name,
			available: true,
			detail: `Uses saved readings from ${target.name}.`,
			drivers: [target.driver],
		};
	}

	if (check.match.driver) {
		const driver = check.match.driver;
		const driverName = driverLabels[driver];
		const label = /\bconnector\b/i.test(driverName)
			? driverName
			: `${driverName} connection`;
		const matching = providers.filter((p) => p.driver === driver);
		if (!matching.length) {
			return {
				label,
				available: false,
				detail: `Requires ${driverLabels[driver]}. Connect and check ${driverLabels[driver]} under Connections before running this check.`,
				drivers: [driver],
			};
		}
		const ok = matching.filter((p) => p.reading?.ok === true);
		if (!ok.length) {
			return {
				label,
				available: false,
				detail: `${driverLabels[driver]} is connected, but no current reading is available. Refresh it under Connections first.`,
				drivers: [driver],
			};
		}
		if (
			driver === "home-assistant" &&
			check.match.kind === "room" &&
			!ok.some(
				(p) =>
					p.homeRooms === true ||
					p.reading?.items.some((item) => item.kind === "room"),
			)
		) {
			return {
				label,
				available: false,
				detail:
					"Home Assistant room readings are disabled on this connection. Enable room readings under Connections first.",
				drivers: ["home-assistant"],
			};
		}
		return {
			label,
			available: true,
			detail: `Uses saved ${driverLabels[driver]} readings.`,
			drivers: [driver],
		};
	}

	if (check.match.kind === "room" || check.match.kind === "scene") {
		const ha = providers.filter((p) => p.driver === "home-assistant");
		const ok = ha.filter((p) => p.reading?.ok === true);
		if (!ha.length) {
			return {
				label: "Home Assistant connection",
				available: false,
				detail:
					"Requires Home Assistant. Connect and check Home Assistant under Connections before running room or scene checks.",
				drivers: ["home-assistant"],
			};
		}
		if (!ok.length) {
			return {
				label: "Home Assistant connection",
				available: false,
				detail:
					"Home Assistant has no current reading. Refresh it under Connections before running room or scene checks.",
				drivers: ["home-assistant"],
			};
		}
		if (
			check.match.kind === "room" &&
			!ok.some(
				(p) =>
					p.homeRooms === true ||
					p.reading?.items.some((item) => item.kind === "room"),
			)
		) {
			return {
				label: "Home Assistant connection",
				available: false,
				detail:
					"Home Assistant room readings are disabled on this connection. Enable room readings under Connections first.",
				drivers: ["home-assistant"],
			};
		}
		return {
			label: "Home Assistant connection",
			available: true,
			detail: "Uses saved Home Assistant readings.",
			drivers: ["home-assistant"],
		};
	}

	if (check.match.kind === "container") {
		const ok = hasOkReading(
			providers,
			(p) =>
				p.driver === "docker" ||
				(p.reading?.items.some((item) => item.kind === "container") ?? false),
		);
		return {
			label: "Docker connector",
			available: ok,
			detail: ok
				? "Uses saved Docker container readings."
				: "Requires Docker connector with a current reading. Connect and check Docker under Connections first.",
			drivers: ["docker"],
		};
	}

	if (check.match.kind === "drive") {
		const ok = hasOkReading(
			providers,
			(p) =>
				storageDrivers.includes(p.driver) ||
				(p.reading?.items.some((item) => item.kind === "drive") ?? false),
		);
		return {
			label: "Storage connection (Synology or UGREEN)",
			available: ok,
			detail: ok
				? "Uses saved storage drive readings."
				: "Requires a Synology or UGREEN connection with a current reading.",
			drivers: storageDrivers,
		};
	}

	if (check.match.kind === "transfer" || check.match.kind === "request") {
		const ok = hasOkReading(
			providers,
			(p) =>
				downloadDrivers.includes(p.driver) ||
				(p.reading?.items.some(
					(item) => item.kind === "transfer" || item.kind === "request",
				) ??
					false),
		);
		return {
			label: "Download or request client",
			available: ok,
			detail: ok
				? "Uses saved download and request readings."
				: "Requires a download or request client with a current reading.",
			drivers: downloadDrivers,
		};
	}

	const ok = providers.some((p) => p.reading?.ok === true);
	return {
		label: "Saved connection readings",
		available: ok,
		detail: ok
			? "Evaluates across saved connection readings."
			: "Connect and check at least one integration under Connections before running custom reading checks.",
	};
}

/** Run every enabled built-in routine and custom check over one state. */
export function evaluateAll(
	state: HubState,
	options: {
		enabled?: (id: RoutineId) => boolean;
		routineOptions?: RoutineOptions;
		checks?: CustomCheck[];
	} = {},
): { routine: RoutineId | "custom"; findings: Finding[] }[] {
	const routineOptions = options.routineOptions ?? defaultRoutineOptions;
	const results: { routine: RoutineId | "custom"; findings: Finding[] }[] =
		builtinRoutines
			.filter((routine) => options.enabled?.(routine.id) ?? true)
			.map((routine) => ({
				routine: routine.id,
				findings: routine.evaluate(state, routineOptions),
			}));
	if (options.checks?.length)
		results.push({
			routine: "custom",
			findings: options.checks.flatMap((check) =>
				evaluateCustomCheck(check, state),
			),
		});
	return results;
}
