import { connectionHealth } from "#/components/connection-health";
import type { Provider } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isBehindProxy } from "#/lib/kb/named-service";
import { matchDeviceProviders } from "#/lib/match-providers";
import {
	type Finding,
	type Severity,
	sortFindings,
	storageProblems,
} from "./catalog";
import {
	buildFindingEvidence,
	type FindingRecord,
	localSource,
} from "./evidence";

/**
 * A checkup is one dated snapshot of the whole home: what the routines found, what each finding
 * rests on, and which sources could not speak. It is built from saved state only, so making or
 * reading one never contacts a device or provider.
 */

export type CoverageState =
	| "current"
	/** Some of it is covered. */
	| "partial"
	| "stale"
	/** It is set up, but its state could not be read. */
	| "unavailable"
	/** It is not set up or turned off, so nothing is known. */
	| "not-covered";

export interface Coverage {
	area:
		| "connection"
		| "docker"
		| "host"
		| "network"
		| "scan"
		| "services"
		| "inventory"
		| "setup"
		| "checks"
		| "upkeep";
	name: string;
	state: CoverageState;
	/** When its evidence was taken. Null when there is none. */
	checkedAt: string | null;
	detail: string;
	providerId?: string;
}

export interface CheckupFinding {
	fingerprint: string;
	routine: Finding["routine"];
	severity: Severity;
	title: string;
	detail: string;
	/** When a check last found it. */
	seenAt: string;
	evidence: {
		name: string;
		/** Null when the source has never been checked. */
		checkedAt: string | null;
		freshness: string;
		providerId?: string;
	}[];
	confidence: "high" | "medium" | "low";
	unknowns: string[];
	/** A suggestion for the owner to review. Ancharr does not carry it out. */
	remediation: string;
}

export interface CheckupReport {
	/** "incomplete": nothing wrong was found, but not everything could be checked. */
	status: "critical" | "attention" | "incomplete" | "clear";
	headline: string;
	counts: Record<Severity, number>;
	coverage: Coverage[];
	findings: CheckupFinding[];
	/** Findings beyond the stored limit. They are in the counts. */
	omittedFindings: number;
	/**
	 * Everyone who may open the checkup may know of the omitted findings. Checkups kept before
	 * per-user proposals were left out do not say so, and nothing tells what they omitted.
	 */
	omittedAreShared?: true;
}

/** A stored checkup. Its ID opens it again. */
export interface Checkup extends CheckupReport {
	id: string;
	startedAt: string;
}
export type CheckupSummary = Pick<
	Checkup,
	"id" | "startedAt" | "status" | "headline"
>;
export interface CheckupHistory {
	checkups: CheckupSummary[];
	/** Pass this back to read the next bounded page; null at the end of history. */
	nextCursor: string | null;
}

export interface CheckupInput {
	now: Date;
	providers: readonly Provider[];
	archive: KnowledgeArchive;
	knowledgeProblem?: string;
	/** The most severe open findings, at least `maxFindings` of them when there are more. */
	findings: readonly FindingRecord[];
	/** All open findings, listed above or not. */
	counts: Readonly<Record<Severity, number>>;
	/** All open findings about one item of a reading. They may already tell of unhealthy storage. */
	itemFindings: readonly FindingRecord[];
	/** The local checks: whether each is on, and whether this checkup finished it. */
	checks: readonly { title: string; enabled: boolean; finished: boolean }[];
	network: {
		enabled: boolean;
		ranges: number;
		lastLookAt: Date | null;
		staleAfterMs: number;
	};
	/** The jobs that look for unknown devices and keep the records. A checkup never starts them. */
	scan: BackgroundJob & {
		/** When the newest range that is approved now was approved. */
		newestRangeAt: Date | null;
	};
	upkeep: BackgroundJob;
	/** When a current look last saw the recorded port of a service open. */
	seenOpenAt: (ip: string, port: number) => string | undefined;
	setup: { status: string; at: Date } | null;
	/** When each check last ran. Left out for a checkup, which has just run them all. */
	lastRunAt?: (routine: Finding["routine"]) => Date | null;
	/** The oldest result among the checks that finished. Left out for a checkup. */
	checksAt?: Date;
}

interface BackgroundJob {
	enabled: boolean;
	/** When it last came to its end. */
	doneAt: Date | null;
	staleAfterMs: number;
}

/** So many findings are kept with a checkup. The counts cover all of them. */
export const maxFindings = 200;
const clockSkewMs = 5 * 60_000;

const remediations: Record<Finding["routine"], string> = {
	"connection-health":
		"Look at the device or app itself first. If it runs, open Connections, compare the address and sign-in, and check it again.",
	"stale-checks":
		"Open Connections and refresh this connection, then decide whether to turn on automatic checks.",
	"storage-capacity":
		"Review what uses the space and the health the storage system itself reports. Confirm a backup before you delete, move or replace anything.",
	"stalled-downloads":
		"Open the download app and read its own message before you retry or remove the item.",
	"inventory-hygiene":
		"Open Knowledge, compare the records with the real device, and correct the one that is wrong.",
	"inventory-drift":
		"Compare the listed containers with Docker, then update the inventory if the change was intended.",
	"pending-approvals":
		"Open Hub AI, read what the proposal changes, and approve or decline it.",
	"device-check":
		"Check that the device has power and network, then compare its recorded address.",
	"network-scan":
		"Confirm that you know this device before you record it or change anything about it.",
	"knowledge-upkeep":
		"Open Knowledge and review the records it names before you change one.",
	custom:
		"Compare the item with the rule under Routines, then decide whether the item or the rule needs a change.",
};

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

/** A NAS export can be older than the check that read it. The older time is the honest one. */
function asOfExport(provider: Provider): Provider {
	const { reading } = provider;
	const exported = reading?.items.find((item) => item.labels?.exported)?.labels
		?.exported;
	if (!reading?.ok || !exported) return provider;
	return Date.parse(exported) >= Date.parse(reading.checkedAt)
		? provider
		: { ...provider, reading: { ...reading, checkedAt: exported } };
}

const connectionStates = {
	ok: "current",
	stale: "stale",
	failed: "unavailable",
	unchecked: "unavailable",
} as const;

function jobState(job: BackgroundJob, now: Date): CoverageState {
	if (!job.enabled) return "not-covered";
	if (!job.doneAt) return "unavailable";
	const age = now.getTime() - job.doneAt.getTime();
	return age > job.staleAfterMs || age < -clockSkewMs ? "stale" : "current";
}

function coverageOf(
	input: CheckupInput,
	providers: readonly Provider[],
): Coverage[] {
	const { now, archive, knowledgeProblem, checks, network, setup } = input;
	const { scan, upkeep } = input;
	const at = now.toISOString();
	const out: Coverage[] = providers.map((provider) => {
		const health = connectionHealth(provider, now.getTime());
		return {
			area: provider.driver === "docker" ? "docker" : "connection",
			name: provider.name,
			state: connectionStates[health.state],
			checkedAt: health.checkedAt ?? null,
			detail: `${health.label}.`,
			providerId: provider.id,
		};
	});
	if (!out.some(({ area }) => area === "connection"))
		out.push({
			area: "connection",
			name: "Connections",
			state: "not-covered",
			checkedAt: null,
			detail: "No connection other than Docker is set up.",
		});
	const docker = providers.filter(({ driver }) => driver === "docker");
	if (!docker.length)
		out.push({
			area: "docker",
			name: "Docker",
			state: "not-covered",
			checkedAt: null,
			detail: "No Docker connection is set up, so no container was checked.",
		});
	// Only the Docker connection of Ancharr's own machine carries that machine's readings.
	const own = docker.find(({ reading }) => reading?.ok && reading.vitals);
	const ownHealth = own && connectionHealth(own, now.getTime());
	out.push({
		area: "host",
		name: "Ancharr host",
		state: ownHealth ? connectionStates[ownHealth.state] : "not-covered",
		checkedAt: ownHealth?.checkedAt ?? null,
		detail: ownHealth
			? "Read together with Docker on this machine."
			: "No saved Docker reading describes the machine Ancharr runs on.",
		...(own && { providerId: own.id }),
	});

	const look = network.lastLookAt;
	const age = look ? now.getTime() - look.getTime() : 0;
	const networkOn = network.enabled && network.ranges > 0;
	const networkState: CoverageState = !networkOn
		? "not-covered"
		: !look
			? "unavailable"
			: age > network.staleAfterMs || age < -clockSkewMs
				? "stale"
				: "current";
	out.push({
		area: "network",
		name: "Network observations",
		state: networkState,
		checkedAt: look?.toISOString() ?? null,
		detail: !network.enabled
			? "The device check is turned off."
			: !network.ranges
				? "No network range is approved, so none was looked at."
				: !look
					? "The device check has not finished a look yet."
					: "The last look was at recorded devices or at part of the approved ranges. Nothing looked again for this.",
	});

	const scanned = jobState(scan, now);
	const isNewer =
		scan.doneAt !== null &&
		scan.newestRangeAt !== null &&
		scan.newestRangeAt > scan.doneAt;
	const scanState: CoverageState = !network.ranges
		? "not-covered"
		: scanned === "current" && isNewer
			? "partial"
			: scanned;
	out.push({
		area: "scan",
		name: "Network scan",
		state: scanState,
		checkedAt: scan.doneAt?.toISOString() ?? null,
		detail: !scan.enabled
			? "The network scan is turned off, so nothing looks for unknown devices."
			: !network.ranges
				? "No network range is approved, so nothing looked for unknown devices."
				: !scan.doneAt
					? "The network scan has not finished a full round yet, so unknown devices may be missing."
					: isNewer
						? "A range was approved after the last full scan, so it may not be covered yet."
						: `The last full scan covered ${plural(network.ranges, "approved range")}. Nothing scanned again for this.`,
	});

	const { hosts = [], services = [] } = archive.inventory;
	out.push({
		area: "inventory",
		name: "Knowledge base",
		state: knowledgeProblem
			? "unavailable"
			: hosts.length || services.length
				? "current"
				: "not-covered",
		checkedAt: knowledgeProblem ? null : at,
		detail:
			knowledgeProblem ??
			`${plural(hosts.length, "device")} and ${plural(services.length, "service")} on record. A record does not prove that something runs.`,
	});

	const reporting = docker
		.filter(
			(provider) => connectionHealth(provider, now.getTime()).state === "ok",
		)
		.map((provider) => {
			// An address that no record, or more than one, claims does not say which device this is.
			const owners = hosts.filter(
				(host) => matchDeviceProviders(host, [provider], ["docker"]).length,
			);
			return {
				provider,
				ownerId: owners.length === 1 ? owners[0].id : undefined,
				ambiguous: owners.length > 1,
				containers: new Set(
					(provider.reading?.items ?? [])
						.filter(({ kind }) => kind === "container")
						.map(({ name }) => name.replace(/^\//, "").toLowerCase()),
				),
			};
		});
	/** When each observation that counts was taken. */
	const observedTimes: string[] = [];
	let observed = 0;
	let unplaced = 0;
	for (const service of services) {
		// Its address is the proxy's, so nothing seen there is about this service.
		if (isBehindProxy(service)) continue;
		const name = service.container?.toLowerCase();
		const named = reporting.filter(
			({ containers }) => name !== undefined && containers.has(name),
		);
		const recorded = hosts.some(({ id }) => id === service.host);
		const times = named
			.filter(({ provider, ownerId, ambiguous }) =>
				recorded
					? ownerId === service.host
					: !ambiguous &&
						matchDeviceProviders(service, [provider], ["docker"]).length > 0,
			)
			.flatMap(({ provider }) => provider.reading?.checkedAt ?? []);
		const open =
			networkState === "current"
				? input.seenOpenAt(service.ip, service.port)
				: undefined;
		if (open) times.push(open);
		if (times.length) {
			observed++;
			observedTimes.push(...times);
		} else if (named.some(({ ownerId }) => ownerId === undefined)) unplaced++;
	}
	// The oldest evidence it rests on.
	const observedAt = observedTimes.sort()[0];
	out.push({
		area: "services",
		name: "Registered services",
		state: knowledgeProblem
			? "unavailable"
			: !services.length
				? "not-covered"
				: !observed
					? "unavailable"
					: observed < services.length
						? "partial"
						: "current",
		checkedAt: observedAt ?? null,
		detail: knowledgeProblem
			? "The list of services could not be read."
			: services.length
				? `${observed} of ${plural(services.length, "service")} ${observed === 1 ? "has" : "have"} a current observation from Docker or the device check.${unplaced ? ` Docker reports ${plural(unplaced, "more container")} by name, but on which device is not known.` : ""}`
				: "No service is on record.",
	});

	out.push({
		area: "setup",
		name: "Setup",
		state:
			setup?.status === "completed"
				? "current"
				: setup?.status === "failed"
					? "unavailable"
					: setup && ["running", "paused", "undoing"].includes(setup.status)
						? "partial"
						: "not-covered",
		checkedAt: setup?.at.toISOString() ?? null,
		detail: setup
			? `The last setup run is recorded as ${setup.status}. That says how setup went, not how things are now.`
			: "No setup run is recorded.",
	});

	const on = checks.filter(({ enabled }) => enabled);
	const missing = checks.filter(
		({ enabled, finished }) => !enabled || !finished,
	);
	const finished = checks.length - missing.length;
	out.push({
		area: "checks",
		name: "Ancharr's own checks",
		state: !on.length
			? "not-covered"
			: !finished
				? "unavailable"
				: missing.length
					? "partial"
					: "current",
		checkedAt: finished ? (input.checksAt?.toISOString() ?? at) : null,
		detail: missing.length
			? `${finished} of ${checks.length} finished. Without a result: ${missing.map(({ title, enabled }) => (enabled ? title : `${title} (off)`)).join(", ")}.`
			: `All ${checks.length} finished.`,
	});
	out.push({
		area: "upkeep",
		name: "Knowledge upkeep",
		state: jobState(upkeep, now),
		checkedAt: upkeep.doneAt?.toISOString() ?? null,
		detail: !upkeep.enabled
			? "Knowledge upkeep is turned off, so duplicate records may go unnoticed."
			: upkeep.doneAt
				? "The last full upkeep of the records. No other one was started for this."
				: "No finished upkeep of the records is known yet.",
	});
	return out;
}

const timed = /^(.*?)(?: check)? at (\d{4}-\d\d-\d\dT[\d:.]+Z)$/;

function describe(
	finding: FindingRecord,
	input: CheckupInput,
	providers: Provider[],
	networkCurrent: boolean,
): CheckupFinding {
	const { now, archive } = input;
	const { unknowns } = buildFindingEvidence(
		finding,
		providers,
		archive,
		now.getTime(),
	);
	let sure = true;
	let direct = true;
	const evidence = finding.source
		.split("; ")
		.map((part): CheckupFinding["evidence"][number] => {
			const [, name = part, at] = timed.exec(part) ?? [];
			if (localSource.test(part)) {
				direct = false;
				const isLook = part.startsWith("Network look");
				if (isLook && !networkCurrent) sure = false;
				return {
					name,
					checkedAt: at ?? (isLook ? null : finding.lastSeen),
					freshness: isLook
						? networkCurrent
							? "Recorded by the device check"
							: "Not confirmed recently"
						: "Ancharr's own records",
				};
			}
			const hits = providers.filter((provider) => provider.name === name);
			const provider = hits.length === 1 ? hits[0] : undefined;
			if (!provider) {
				sure = false;
				return {
					name,
					checkedAt: at ?? null,
					freshness: hits.length ? "Source is ambiguous" : "No longer saved",
				};
			}
			const saved = input.providers.find(({ id }) => id === provider.id);
			const health = connectionHealth(provider, now.getTime());
			const earlier = at !== undefined && at !== saved?.reading?.checkedAt;
			if (earlier || health.state === "stale" || health.state === "unchecked")
				sure = false;
			if (health.state === "failed") direct = false;
			return {
				name,
				checkedAt: (earlier ? at : health.checkedAt) ?? null,
				freshness: earlier ? "From an earlier reading" : health.label,
				providerId: provider.id,
			};
		});
	// The curator's findings come from its own looks. All others were due in this checkup.
	const look = ["device-check", "network-scan", "knowledge-upkeep"].includes(
		finding.routine,
	);
	if (
		!look &&
		Date.parse(finding.lastSeen) <
			(input.lastRunAt?.(finding.routine) ?? now).getTime()
	) {
		sure = false;
		unknowns.push("The last check could not confirm whether it still holds.");
	}
	if (evidence.some(({ checkedAt }) => checkedAt === null))
		unknowns.push("The time of its evidence is not known.");
	return {
		fingerprint: finding.fingerprint,
		routine: finding.routine,
		severity: finding.severity,
		title: finding.title,
		detail: finding.detail,
		seenAt: finding.lastSeen,
		evidence,
		confidence: !sure ? "low" : direct ? "high" : "medium",
		unknowns,
		remediation: remediations[finding.routine],
	};
}

/** Storage that saved state calls unhealthy while no open finding says so. */
function untoldStorage(
	{ now, archive, itemFindings }: CheckupInput,
	providers: readonly Provider[],
): FindingRecord[] {
	const nothing: KnowledgeArchive = { version: 1, inventory: {}, facts: [] };
	return [
		...providers.flatMap((provider) =>
			storageProblems([provider], nothing).map((problem) => ({
				...problem,
				source: `${provider.name} check at ${provider.reading?.checkedAt}`,
			})),
		),
		...storageProblems(providers, archive)
			.filter(({ recorded }) => recorded)
			.map((problem) => ({ ...problem, source: "Knowledge base hosts" })),
	]
		.filter(({ toldBy }) => !toldBy || !itemFindings.some(toldBy))
		.map(({ text, source }) => ({
			fingerprint: `storage:${text}`,
			routine: "storage-capacity",
			severity: "warning",
			title: "Storage needs attention",
			detail: text,
			subject: { type: "item", id: "storage", name: "Storage" },
			source,
			ask: "",
			status: "open",
			firstSeen: now.toISOString(),
			lastSeen: now.toISOString(),
		}));
}

/** The overall status and its headline, from the counts and the coverage alone. */
function summarize(
	counts: CheckupReport["counts"],
	coverage: readonly Coverage[],
): Pick<CheckupReport, "status" | "headline"> {
	const gaps = coverage.filter(({ state }) => state !== "current").length;
	const found = [
		counts.critical && `${counts.critical} critical`,
		counts.warning && plural(counts.warning, "warning"),
	].filter(Boolean);
	const headline = [
		...(found.length
			? found
			: [gaps ? "No problems found in what was checked" : "No problems found"]),
		counts.info && plural(counts.info, "note"),
		gaps && `${gaps} of ${coverage.length} sources not fully covered`,
	]
		.filter(Boolean)
		.join(" · ");
	return {
		status: counts.critical
			? "critical"
			: counts.warning
				? "attention"
				: gaps
					? "incomplete"
					: "clear",
		headline,
	};
}

/**
 * The report as if it had never held the findings that `hidden` picks: list, counts and headline.
 * Omitted findings that are not known to be shared cannot be asked about, so they go as well.
 */
export function withoutFindings<T extends CheckupReport>(
	report: T,
	hidden: (finding: CheckupFinding) => boolean,
): T {
	const findings = report.findings.filter((finding) => !hidden(finding));
	const dropOmitted =
		report.omittedFindings > 0 && report.omittedAreShared !== true;
	const counts = dropOmitted
		? { critical: 0, warning: 0, info: 0 }
		: { ...report.counts };
	if (dropOmitted) for (const { severity } of findings) counts[severity]++;
	else
		for (const finding of report.findings)
			if (hidden(finding))
				counts[finding.severity] = Math.max(0, counts[finding.severity] - 1);
	return {
		...report,
		...summarize(counts, report.coverage),
		counts,
		findings,
		omittedFindings: dropOmitted ? 0 : report.omittedFindings,
	};
}

export function buildCheckup(input: CheckupInput): CheckupReport {
	const providers = input.providers.map(asOfExport);
	const coverage = coverageOf(input, providers);
	const untold = untoldStorage(input, input.providers);
	const counts = { ...input.counts };
	for (const { severity } of untold) counts[severity]++;
	const shown = sortFindings([...input.findings, ...untold]).slice(
		0,
		maxFindings,
	);
	const networkCurrent = coverage.some(
		({ area, state }) => area === "network" && state === "current",
	);
	return {
		...summarize(counts, coverage),
		counts,
		coverage,
		findings: shown.map((finding) =>
			describe(finding, input, providers, networkCurrent),
		),
		omittedFindings:
			counts.critical + counts.warning + counts.info - shown.length,
	};
}
