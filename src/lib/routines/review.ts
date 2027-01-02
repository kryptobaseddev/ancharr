import { connectionHealth } from "#/components/connection-health";
import type { DesktopPage } from "#/components/hub-navigation";
import type { Driver, Provider } from "#/lib/adapters/providers";
import { shownText } from "#/lib/discovery/text";
import {
	type Finding,
	type NotChecked,
	type PendingApproval,
	type Severity,
	sortFindings,
} from "./catalog";
import type {
	CheckupFinding,
	CheckupReport,
	CheckupSummary,
	Coverage,
	CoverageState,
} from "./checkup";

/**
 * The state of the home between two checkups: what is open, what a person said about it, what was
 * not checked. The strip on Overview, the Review page and the hub_review tool all read this one
 * object. It keeps nothing: findings, approvals and questions stay where they live.
 */

export const reviewAreas = {
	network: "Network",
	storage: "Storage",
	apps: "Apps and containers",
	backups: "Backups",
	security: "Security",
	smart: "Smart home",
} as const;
export type ReviewAreaId = keyof typeof reviewAreas;

const driverAreas: Record<Driver, ReviewAreaId> = {
	technitium: "network",
	pihole: "network",
	adguard: "network",
	npm: "network",
	caddy: "network",
	traefik: "network",
	tailscale: "network",
	unifi: "network",
	opnsense: "network",
	synology: "storage",
	ugreen: "storage",
	docker: "apps",
	beszel: "apps",
	plex: "apps",
	tautulli: "apps",
	jellyfin: "apps",
	radarr: "apps",
	sonarr: "apps",
	lidarr: "apps",
	bazarr: "apps",
	prowlarr: "apps",
	overseerr: "apps",
	sabnzbd: "apps",
	nzbget: "apps",
	qbittorrent: "apps",
	"home-assistant": "smart",
};

/** The checks an area needs before it can be called good, and what is missing without a source. */
const areaNeeds: Record<
	ReviewAreaId,
	{ checks: readonly Finding["routine"][]; none: string }
> = {
	network: {
		checks: ["connection-health", "device-check", "network-scan"],
		none: "Nothing about the network was checked.",
	},
	storage: {
		checks: ["connection-health", "storage-capacity"],
		none: "No storage device is connected.",
	},
	apps: {
		checks: ["connection-health", "stalled-downloads", "inventory-drift"],
		none: "No app and no Docker is connected.",
	},
	backups: {
		checks: ["device-check"],
		none: "No connection reports when a backup last succeeded.",
	},
	security: {
		checks: ["device-check"],
		none: "No connection with a certificate Ancharr can check.",
	},
	smart: {
		checks: ["connection-health"],
		none: "No smart home connection is set up.",
	},
};

export interface ReviewArea {
	id: ReviewAreaId;
	label: string;
	/** "good" only when all of it was checked and nothing is open. */
	status: "critical" | "attention" | "note" | "partial" | "unknown" | "good";
	open: number;
	/** Sources with a current reading, of all known for this area. */
	checked: number;
	total: number;
	detail: string;
}

export interface ReviewItem {
	id: string;
	source: "finding" | "storage" | "approval" | "question";
	/** Null when it is about Ancharr itself or the records. */
	area: ReviewAreaId | null;
	severity: Severity;
	title: string;
	detail: string;
	/** What found it, in words. */
	foundBy: string;
	/** Whether the problem is there. Only a check changes it. */
	condition: "open" | "resolved";
	/** What a person said about it. It never changes the condition. */
	response: "none" | "acknowledged";
	firstSeen: string | null;
	lastSeen: string | null;
	resolvedAt: string | null;
	evidence: CheckupFinding["evidence"];
	unknowns: string[];
	/** A suggestion for the owner to review. Ancharr does not carry it out. */
	suggestion: string;
	/** The page it is about, and the connection on it. */
	page: DesktopPage;
	connectionId?: string;
	/** A ready question for Hub AI. */
	ask?: string;
}

export interface ReviewGap {
	id: string;
	name: string;
	area: ReviewAreaId | null;
	state: "not-run" | "off" | Exclude<CoverageState, "current">;
	why: string;
	/** When it was last known. */
	checkedAt: string | null;
}

export interface HubReview {
	status: "clear" | "attention" | "critical" | "unchecked";
	headline: string;
	/** When a check last ran. Null when none ever did. */
	checkedAt: string | null;
	/** Everything open, listed below or not. */
	open: number;
	/** Open, and nobody has said "Got it" yet. Listed first. */
	waiting: number;
	areas: ReviewArea[];
	items: ReviewItem[];
	/** Open items beyond the listed ones. */
	omitted: number;
	/** Solved lately, newest first. */
	resolved: ReviewItem[];
	notChecked: ReviewGap[];
	checkups: CheckupSummary[];
	/** Reads older checkups. Null when these are all of them. */
	checkupsCursor?: string | null;
}

/** A finding as it is stored, with what a person said about it. */
export interface KnownFinding extends Finding {
	acknowledged?: boolean;
	firstSeen?: string;
	lastSeen?: string;
	resolvedAt?: string | null;
}

export interface ReviewInput {
	now: Date;
	briefing: {
		status: HubReview["status"];
		headline: string;
		lastRunAt: string | null;
		notChecked?: readonly NotChecked[];
	};
	report: CheckupReport;
	/** The stored rows behind the findings of the report. */
	findings: readonly KnownFinding[];
	resolved: readonly KnownFinding[];
	providers: readonly Provider[];
	routines: readonly { id: string; title: string; enabled: boolean }[];
	/** Those this reader may see. One without a target does not name it. */
	approvals: readonly PendingApproval[];
	/** How many more wait that this reader may not see. */
	otherApprovals?: number;
	/** What the network upkeep asks. */
	questions: readonly { key: string; title: string; why: string }[];
	/** How many questions of a setup run wait. Their text stays in setup. */
	setupQuestions: number;
	checkups: CheckupSummary[];
	checkupsCursor?: string | null;
}

const maxItems = 50;
const titleLength = 160;
const detailLength = 320;

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

/** The page on which a person can look into a finding. */
export function handlingPage({
	routine,
	subject,
}: Pick<Finding, "routine" | "subject">): DesktopPage {
	// A check that could not run is about the routines, whichever one it was.
	if (subject.id === "ancharr-checks") return "routines";
	if (routine === "inventory-drift") return "containers";
	if (routine === "stalled-downloads") return "downloads";
	if (routine === "pending-approvals") return "ai";
	if (routine === "inventory-hygiene" || routine === "knowledge-upkeep")
		return "knowledge";
	if (routine === "network-scan") return "network";
	if (routine === "device-check") {
		if (subject.type === "host") return "devices";
		if (subject.type === "service") return "services";
	}
	return "connections";
}

function areaOf(
	{ routine, subject, fingerprint }: Finding,
	source: Provider | undefined,
): ReviewAreaId | null {
	if (subject.id === "ancharr-checks") return null;
	if (routine === "storage-capacity") return "storage";
	if (routine === "stalled-downloads" || routine === "inventory-drift")
		return "apps";
	if (routine === "network-scan") return "network";
	if (routine === "device-check") {
		if (/:backup(?::|-stopped$)/.test(fingerprint)) return "backups";
		if (subject.name === "Certificate" || subject.name === "Certificate key")
			return "security";
		if (fingerprint.endsWith(":filling")) return "storage";
		return "network";
	}
	const item = source?.reading?.items.find(({ id }) => id === subject.id);
	if (item?.kind === "drive") return "storage";
	return source ? driverAreas[source.driver] : null;
}

function areaOfCoverage(
	{ area, providerId }: Coverage,
	providers: ReadonlyMap<string, Provider>,
): ReviewAreaId | null {
	if (area === "network" || area === "scan") return "network";
	if (area === "docker" || area === "services") return "apps";
	const provider =
		area === "connection" ? providers.get(providerId ?? "") : undefined;
	return provider ? driverAreas[provider.driver] : null;
}

/** Backup dates and certificates come inside the readings of other connections. */
function carried(
	providers: readonly Provider[],
	now: Date,
): Record<"backups" | "security", ReviewGap["state" | "why"][]> & {
	gaps: ReviewGap[];
} {
	const out = { backups: [], security: [], gaps: [] } as ReturnType<
		typeof carried
	>;
	for (const provider of providers) {
		const { reading, id, name } = provider;
		const fresh = connectionHealth(provider, now.getTime()).state === "ok";
		for (const backup of reading?.backups ?? []) {
			const why = !fresh
				? "The reading that tells of it is not current."
				: !backup.lastSuccessAt
					? "When it last succeeded is not known."
					: "";
			out.backups.push(why);
			if (why)
				out.gaps.push({
					id: `backup:${id}:${backup.name}`,
					name: shownText(`Backup ${backup.name} on ${name}`, titleLength),
					area: "backups",
					state: fresh ? "unavailable" : "stale",
					why,
					checkedAt: reading?.checkedAt ?? null,
				});
		}
		if (reading?.certificate) out.security.push(fresh ? "" : "stale");
	}
	return out;
}

const coverageChecks: Partial<Record<Coverage["area"], Finding["routine"]>> = {
	network: "device-check",
	scan: "network-scan",
	upkeep: "knowledge-upkeep",
};

export function buildReview(input: ReviewInput): HubReview {
	const { now, briefing, report, providers, routines, approvals } = input;
	const byId = new Map(providers.map((provider) => [provider.id, provider]));
	const rows = new Map(input.findings.map((row) => [row.fingerprint, row]));
	const titles = new Map(routines.map(({ id, title }) => [id, title]));
	const waitingApprovals = new Set(approvals.map(({ id }) => id));

	const toItem = (
		finding: KnownFinding,
		described?: CheckupFinding,
	): ReviewItem => {
		const connectionId =
			finding.subject.type === "provider"
				? finding.subject.id
				: described?.evidence.find(({ providerId }) => providerId)?.providerId;
		const page = handlingPage(finding);
		return {
			id: finding.fingerprint,
			source: "finding",
			area: areaOf(finding, byId.get(connectionId ?? "")),
			severity: finding.severity,
			title: shownText(finding.title, titleLength),
			detail: shownText(finding.detail, detailLength),
			foundBy: titles.get(finding.routine) ?? "Custom checks",
			condition: "open",
			response: finding.acknowledged ? "acknowledged" : "none",
			firstSeen: finding.firstSeen ?? null,
			lastSeen: finding.lastSeen ?? null,
			resolvedAt: null,
			evidence: (described?.evidence ?? []).map((entry) => ({
				...entry,
				name: shownText(entry.name, titleLength),
			})),
			unknowns: (described?.unknowns ?? []).map((text) =>
				shownText(text, detailLength),
			),
			suggestion: described?.remediation ?? "",
			page,
			...(page === "connections" &&
				byId.has(connectionId ?? "") && { connectionId }),
			ask: finding.ask,
		};
	};

	const own = { area: null, unknowns: [], resolvedAt: null } as const;
	const decisions: ReviewItem[] = [
		...approvals.map(
			({ id, action, target, expiresAt }): ReviewItem => ({
				...own,
				unknowns: [],
				id: `approval:${id}`,
				source: "approval",
				severity: "warning",
				title: shownText(
					`Approve or decline: ${action.replaceAll("_", " ")}`,
					titleLength,
				),
				detail: shownText(
					[
						target,
						`expires in ${plural(Math.max(1, Math.round((Date.parse(expiresAt) - now.getTime()) / 60_000)), "minute")}`,
					]
						.filter(Boolean)
						.join(" · "),
					detailLength,
				),
				foundBy: "Proposed changes",
				condition: "open",
				response: "none",
				firstSeen: null,
				lastSeen: null,
				evidence: [],
				suggestion: "Read the exact plan before anything runs.",
				page: "ai",
			}),
		),
		...input.questions.map(
			({ key, title, why }): ReviewItem => ({
				...own,
				unknowns: [],
				id: `question:${key}`,
				source: "question",
				severity: "warning",
				title: shownText(title, titleLength),
				detail: shownText(why, detailLength),
				foundBy: "Your network",
				condition: "open",
				response: "none",
				firstSeen: null,
				lastSeen: null,
				evidence: [],
				suggestion: "",
				page: "review",
			}),
		),
	];
	const others = input.otherApprovals ?? 0;
	if (others)
		decisions.push({
			...own,
			unknowns: [],
			id: "approval:others",
			source: "approval",
			severity: "warning",
			title: `${plural(others, approvals.length ? "other proposed change" : "proposed change")} ${others === 1 ? "waits" : "wait"} for an administrator`,
			detail: "Only an administrator sees what they would change.",
			foundBy: "Proposed changes",
			condition: "open",
			response: "none",
			firstSeen: null,
			lastSeen: null,
			evidence: [],
			suggestion: "",
			page: "review",
		});
	if (input.setupQuestions)
		decisions.push({
			...own,
			unknowns: [],
			id: "question:setup",
			source: "question",
			severity: "warning",
			title: `Setup has ${plural(input.setupQuestions, "question")} for you`,
			detail: "Setup continues with your answer.",
			foundBy: "Setup",
			condition: "open",
			response: "none",
			firstSeen: null,
			lastSeen: null,
			evidence: [],
			suggestion: "",
			page: "overview",
		});

	const found = report.findings.flatMap((described): ReviewItem[] => {
		const row = rows.get(described.fingerprint);
		if (row) {
			// The proposal itself is listed, so the note that it waits is not one more thing.
			if (
				row.routine === "pending-approvals" &&
				waitingApprovals.has(row.subject.id)
			)
				return [];
			return [toItem(row, described)];
		}
		// Storage that saved state calls unhealthy while no stored finding tells of it.
		return [
			{
				...toItem(
					{
						...described,
						subject: { type: "item", id: "storage", name: "Storage" },
						source: "",
						ask: "",
					},
					described,
				),
				source: "storage",
				foundBy: "Saved storage readings",
				page: "devices",
				connectionId: undefined,
				ask: undefined,
			},
		];
	});
	const all = sortFindings([...decisions, ...found]);
	const fresh = all.filter(({ response }) => response === "none");
	const items = [
		...fresh,
		...all.filter(({ response }) => response !== "none"),
	];

	// A critical problem that is still there is listed however long the list is; the rest share the room.
	let room =
		maxItems - items.filter(({ severity }) => severity === "critical").length;
	const listed = items.filter(
		({ severity }) => severity === "critical" || room-- > 0,
	);

	const missing = new Map(
		(briefing.notChecked ?? []).map((gap) => [gap.id, gap]),
	);
	for (const { id, title, enabled } of routines)
		if (!enabled)
			missing.set(id, { id, title, why: "You turned this check off." });
	const off = new Set(
		routines.flatMap(({ id, enabled }) => (enabled ? [] : [id])),
	);
	const inside = carried(providers, now);
	const notChecked: ReviewGap[] = [
		...[...missing.values()].map(
			({ id, title, why }): ReviewGap => ({
				id,
				name: shownText(title, titleLength),
				area: null,
				state: off.has(id) ? "off" : "not-run",
				why: shownText(why, detailLength),
				checkedAt: null,
			}),
		),
		...report.coverage.flatMap((entry): ReviewGap[] => {
			const { state, area, name, detail, checkedAt, providerId } = entry;
			// Each check is listed by itself above.
			if (
				state === "current" ||
				area === "checks" ||
				missing.has(coverageChecks[area] ?? "")
			)
				return [];
			return [
				{
					id: `${area}:${providerId ?? name}`,
					name: shownText(name, titleLength),
					area: areaOfCoverage(entry, byId),
					state,
					why: shownText(detail, detailLength),
					checkedAt,
				},
			];
		}),
		...inside.gaps,
	];

	const areas = (Object.keys(reviewAreas) as ReviewAreaId[]).map((id) => {
		const open = all.filter(({ area }) => area === id);
		const sources =
			id === "backups" || id === "security"
				? inside[id].map((why) => !why)
				: report.coverage
						// Only what is set up counts as a source. The rest is listed as not checked.
						.filter(
							(entry) =>
								areaOfCoverage(entry, byId) === id &&
								entry.state !== "not-covered",
						)
						.map(({ state }) => state === "current");
		const checked = sources.filter(Boolean).length;
		const unrun = areaNeeds[id].checks.filter((check) => missing.has(check));
		const complete = checked === sources.length && !unrun.length;
		const has = (severity: Severity) =>
			open.some((item) => item.severity === severity);
		const status: ReviewArea["status"] = has("critical")
			? "critical"
			: has("warning")
				? "attention"
				: !checked
					? "unknown"
					: // Certificates are all that Ancharr checks here, so it never calls security good.
						!complete || id === "security"
						? "partial"
						: open.length
							? "note"
							: "good";
		return {
			id,
			label: reviewAreas[id],
			status,
			open: open.length,
			checked,
			total: sources.length,
			detail: [
				!sources.length
					? areaNeeds[id].none
					: id === "security"
						? `${checked} of ${plural(sources.length, "certificate")} checked. Sign-ins and open ports are not.`
						: `${checked} of ${plural(sources.length, id === "backups" ? "backup" : "source")} checked.`,
				unrun.length &&
					`No current result: ${unrun.map((check) => titles.get(check) ?? check).join(", ")}.`,
			]
				.filter(Boolean)
				.join(" "),
		};
	});

	const open = items.length + report.omittedFindings;
	return {
		status: briefing.status,
		headline: briefing.headline,
		checkedAt: briefing.lastRunAt,
		open,
		waiting: fresh.length + report.omittedFindings,
		areas,
		items: listed,
		omitted: open - listed.length,
		resolved: input.resolved.map((row) => ({
			...toItem(row),
			condition: "resolved" as const,
			resolvedAt: row.resolvedAt ?? null,
		})),
		notChecked,
		checkups: input.checkups,
		checkupsCursor: input.checkupsCursor,
	};
}
