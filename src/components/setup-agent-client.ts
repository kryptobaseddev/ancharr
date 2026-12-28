import { queryOptions } from "@tanstack/react-query";
import type { Driver } from "#/lib/adapters/providers";
import type { HomeKind } from "#/lib/discovery/self-description";
import type { PrivateSnapshotReadToken } from "#/lib/offline-snapshot";
import { isOfflineWriteBlockedError } from "#/lib/offline-status";
import { SessionChangedError, sessionRequest } from "#/lib/owner-request";

/**
 * The only module that knows the setup agent's HTTP contract. Components use these types and
 * functions, so a contract change is made here once.
 */
export const setupPhases = [
	"orient",
	"sweep",
	"identify",
	"connect",
	"crawl",
	"correlate",
	"propose",
	"document",
	"schedule",
	"report",
] as const;
export type SetupPhase = (typeof setupPhases)[number];
export type SetupPace = "normal" | "slow";

export interface SetupRun {
	id: string;
	status:
		| "running"
		| "paused"
		| "cancelled"
		| "completed"
		| "failed"
		/** An undo is at work; the hub refuses everything else until it is done. */
		| "undoing"
		| "undone";
	phase: SetupPhase;
	pauseReason:
		| "owner"
		| "budget"
		| "restart"
		| "ips"
		| "knowledge"
		/** A network in the scan is no longer approved; the run's error says which rule. */
		| "range"
		/** Whoever started the run is no administrator any more; one who resumes takes it over. */
		| "starter"
		| null;
	pace: SetupPace;
	scope: { ranges: string[] };
	budget: { maxSteps: number; maxTokens: number; maxDurationMs: number };
	usage: { steps: number; tokens: number; activeMs: number };
	/** Whether a checked AI model was available. Tokens in usage say whether it was used. */
	model: boolean;
	createdAt: string;
	updatedAt: string;
	/** When the run last got somewhere. Unlike updatedAt, counting steps does not move it. */
	progressAt?: string | null;
	finishedAt: string | null;
	error: string | null;
}

export interface SetupWork {
	id: string;
	kind: "candidate" | "lead" | "assessment" | "connection";
	status: "open" | "waiting" | "done" | "skipped";
	ip: string | null;
	port: number | null;
	driver: Driver | null;
	/** May be text a device reported. Always rendered as plain text. */
	label: string;
	confidence: number;
	detail: Record<string, unknown>;
}

export interface SetupQuestion {
	id: string;
	batch: number;
	kind: "choice" | "credential" | "scope" | "consent";
	prompt: string;
	choices: { id: string; label: string }[];
	allowText: boolean;
	/** The hub's own label saying what free text is for. Without one there is no text field. */
	textPurpose?: string | null;
	workId: string | null;
	status: "open" | "answered" | "dismissed";
	answer: { choice: string | null; text: string | null } | null;
	/** Text a device reported, kept apart from the prompt so it can be quoted. */
	reported: { text: string; source: string } | null;
	/** Server-owned facts for a key request; never text from the network or the model. */
	credential: {
		driver: Driver;
		origin: string;
		tlsKeySha256: string | null;
		previousOrigin: string | null;
		/** The certificate key the earlier credential was tied to, when it differs. */
		previousTlsKeySha256?: string | null;
		/** Other addresses where the same product answers. */
		sameProductAt?: string[];
	} | null;
}

export interface SetupChange {
	id: string;
	kind:
		| "host"
		| "service"
		| "fact"
		| "link"
		| "network"
		| "provider"
		| "routine"
		| "check";
	target: string;
	after: unknown;
	/** The proposal the owner decides in Hub AI, when there is one. */
	jobId: string | null;
	/** Why a held change was not made, in the proposal's own word. */
	jobStatus?: string;
	/** held: it waits for the owner in Hub AI. approved and declined: what an administrator decided there. */
	status:
		| "intent"
		| "applied"
		| "undone"
		| "conflict"
		| "manual"
		| "failed"
		| "held"
		| "approved"
		| "declined";
}

export interface SetupEvent {
	seq: number;
	type: string;
	phase: SetupPhase;
	text: string;
	data: Record<string, unknown>;
	at: string;
}

/** What the owner can pick for one plan item, by the id the command sends. */
export const planChoices = {
	dnsProviderId: { list: "dnsProviders", label: "DNS connection" },
	proxyProviderId: { list: "proxyProviders", label: "Proxy connection" },
	certificateId: { list: "certificates", label: "Certificate" },
	accessListId: { list: "accessLists", label: "Access list" },
	tailscaleProviderId: {
		list: "tailscaleProviders",
		label: "Tailscale connection",
	},
	nodeId: { list: "devices", label: "Tailscale device" },
} as const;
export type PlanChoice = keyof typeof planChoices;

/** One pick as the hub takes it: NGINX Proxy Manager counts its lists in numbers. */
export type PlanPick = {
	[Key in PlanChoice]?: Key extends "certificateId" | "accessListId"
		? number
		: string;
};
/** The id comes from the list the hub offered for this key, so it has the key's own type. */
export const planPick = (key: PlanChoice, id: PlanOption["id"]): PlanPick => ({
	[key]: id,
});

/** Text another system reported. Always shown quoted, as plain text. */
export type Untrusted = { untrusted: true; text: string };
/** The hub adds the id to labels that would otherwise read the same. */
export type PlanOption = {
	id: string | number;
	label: Untrusted;
	/** DNS servers only: whether this server answers for the zone. */
	authoritative?: boolean;
};

export interface SetupPlanItem {
	id: string;
	system: "dns" | "proxy" | "tailscale";
	summary: string;
	/** What the action is given; names the record it is about. */
	input?: unknown;
	/** Null until the hub has read the other system's current state. */
	before: unknown;
	after: unknown;
	status:
		| "proposed"
		| "approved"
		| "rejected"
		| "applying"
		| "applied"
		/** Sent, but the hub could not confirm what became of it. */
		| "unverified"
		| "failed"
		| "manual";
	/** Fixed text: why it failed, or why the owner has to do it. */
	reason: string | null;
	/** One fixed line to read with the change, such as that the app can run programs. */
	note?: string;
	/** Every id the action needs is chosen; only then is the item previewed and approved. */
	ready?: boolean;
	/** Present lists need a choice; the server preselects one where it can. */
	options?:
		| (Partial<
				Record<(typeof planChoices)[PlanChoice]["list"], PlanOption[]>
		  > & {
				chosen: Partial<Record<PlanChoice, string | number | null>>;
				/** Picks the owner made; the hub keeps them. */
				ownerPicked?: string[];
				/** The exact device name the owner must type before it can be tagged. */
				confirmDevice?: string | null;
		  })
		| null;
}

/** How two recorded devices or services belong together, by record id. */
export interface SetupRelation {
	from: string;
	to: string;
	kind: "proxy" | "dns" | "vpn" | "network" | "storage" | "media" | "runs-on";
	/** Concluded by setup; false once the owner recorded it. */
	inferred: boolean;
	/** The domain name on a proxy or DNS relation. */
	name?: Untrusted | null;
}

/** What a record is called now, by the reference changes and conclusions use for it. */
export interface SetupRecord {
	ref: string;
	name: string;
	address: string | null;
	/** False while only setup wrote it: its name can then be text from the network. */
	confirmed: boolean;
}

/** A device that answered the scans, with its name and what it says it is. All of it may be text from the network. */
export interface SetupDevice {
	ip: string;
	/** When the saved scan heard this address, or when that scan started. */
	seenAt?: string;
	asked?: true;
	knownAs?: string;
	ownName?: true;
	says?: { kind?: HomeKind; product?: string };
	/** Its record. An id says that addresses belong to one device. */
	device?: { id?: string; name: string; confirmed: boolean };
}

export interface SetupRunView {
	run: SetupRun;
	devices?: SetupDevice[];
	work: SetupWork[];
	questions: SetupQuestion[];
	changes: SetupChange[];
	events: SetupEvent[];
	plans: SetupPlanItem[];
	/** Covers the exact changes shown; approval is refused when they differ. */
	planHash: string | null;
	relations?: SetupRelation[];
	records?: SetupRecord[];
	progress: { hostsDone: number; hostsTotal: number } | null;
}

/** One setup in the list of all of them. */
export type SetupRunSummary = Pick<
	SetupRun,
	"id" | "status" | "createdAt" | "finishedAt"
> & { ranges: string[] };

export interface SetupSnapshot {
	view: SetupRunView | null;
	suggestedRange: string | null;
	/** The container's own networks, which setup never scans. */
	excludedRanges: string[];
	/** Every setup, newest first. */
	runs?: SetupRunSummary[];
	/** The pace the owner chose before. */
	preferredPace?: SetupPace | null;
}

export type SetupCommand =
	| {
			op: "start";
			ranges: string[];
			pace: SetupPace;
			confirmWide: boolean;
			confirmTailscale: boolean;
	  }
	| { op: "pause" | "cancel"; runId: string }
	| {
			op: "resume";
			runId: string;
			pace?: SetupPace;
			/** The owner approves this run's networks again. */
			approveRanges?: boolean;
	  }
	| { op: "steer"; runId: string; text: string }
	| {
			op: "answer";
			runId: string;
			questionId: string;
			choice: string | null;
			text: string | null;
	  }
	| {
			op: "credential";
			runId: string;
			questionId: string;
			identity?: string;
			token?: string;
	  }
	| {
			op: "plan";
			runId: string;
			decision: "approve" | "reject";
			planHash: string;
			/** For an approval: exactly the items the card counted. The hub refuses any other set. */
			items?: string[];
			/** Typed device names by item id; an item left out stays open. */
			confirmNames?: Record<string, string>;
	  }
	| ({
			op: "plan-choice";
			runId: string;
			itemId: string;
			applyToAll?: boolean;
	  } & PlanPick)
	| { op: "undo"; runId: string; changeId?: string }
	/** The owner's names for what setup could not identify, all as one step. */
	| {
			op: "names";
			runId: string;
			/** With what the record was called on the screen, so a newer name is not replaced. */
			names: { workId: string; name: string; shown?: string }[];
	  }
	| { op: "undo-names"; runId: string; batch: string }
	/** The owner says a weak match is right, so setup goes on with it as that service. */
	| { op: "confirm-service"; runId: string; workId: string; service: string }
	| {
			op: "budget";
			runId: string;
			budget: {
				maxSteps?: number;
				maxTokens?: number;
				maxDurationMinutes?: number;
			};
	  };

export interface UndoReport {
	undone: number;
	conflicts: number;
	manual: number;
	/** Names, with the address, of what stayed because it changed since. May be from the network. */
	kept?: string[];
	/** The same for what stayed because a record that stays belongs to it. */
	needed?: string[];
}

export type SetupReply = {
	view: SetupRunView | null;
	report?: UndoReport;
	/** Fixed text about something the hub is still finishing. */
	notice?: string;
};

const agentPath = "/api/ai/settings?agent";
const EVENT_PAGE = 500;
/** Reading can include a look at the DNS server and the proxy. Longer than this is no answer. */
const READ_TIMEOUT_MS = 30_000;
const MAX_PAGES = 40;

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Reject a reply the screen cannot draw, so it shows an error instead of crashing. */
export function parseView(value: unknown): SetupRunView | null {
	if (value === null) return null;
	if (
		!record(value) ||
		!record(value.run) ||
		typeof value.run.id !== "string" ||
		!record(value.run.scope) ||
		!Array.isArray(value.run.scope.ranges) ||
		!record(value.run.budget) ||
		!record(value.run.usage) ||
		!["work", "questions", "changes", "events", "plans"].every((key) =>
			Array.isArray(value[key]),
		)
	)
		throw new Error("Invalid setup response");
	return value as unknown as SetupRunView;
}

/** Keep events already read: polling only asks for newer ones. */
export function mergeView(
	previous: SetupRunView | null | undefined,
	next: SetupRunView | null,
): SetupRunView | null {
	if (!next || previous?.run.id !== next.run.id) return next;
	const events = new Map(
		[...previous.events, ...next.events].map((event) => [event.seq, event]),
	);
	return {
		...next,
		events: [...events.values()].sort((a, b) => a.seq - b.seq),
	};
}

/** Read one run, or the latest, paging through events the browser has not seen yet. */
export async function readSetup(
	previous?: SetupSnapshot,
	signal?: AbortSignal,
	runId?: string,
): Promise<SetupSnapshot> {
	let view = previous?.view ?? null;
	const path = runId ? (`${agentPath}&run=${runId}` as const) : agentPath;
	const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
	const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
	for (let page = 0; ; page++) {
		const after = view?.events.at(-1)?.seq ?? 0;
		const body = await sessionRequest<unknown>(
			after ? `${path}&after=${after}` : path,
			undefined,
			stop,
		);
		if (!record(body)) throw new Error("Invalid setup response");
		const next = parseView(body.view ?? null);
		if (next && after && next.run.id !== view?.run.id) {
			// A new run replaced the one on screen: read its events from the start.
			view = null;
			continue;
		}
		view = mergeView(view, next);
		if (!next || next.events.length < EVENT_PAGE || page >= MAX_PAGES)
			return {
				view,
				suggestedRange:
					typeof body.suggestedRange === "string" ? body.suggestedRange : null,
				excludedRanges: Array.isArray(body.excludedRanges)
					? body.excludedRanges.filter((item) => typeof item === "string")
					: [],
				...(Array.isArray(body.runs) && {
					runs: body.runs.filter(
						(run) =>
							record(run) &&
							typeof run.id === "string" &&
							Array.isArray(run.ranges),
					) as SetupRunSummary[],
				}),
				preferredPace:
					body.preferredPace === "slow" || body.preferredPace === "normal"
						? body.preferredPace
						: null,
			};
	}
}

/** Without a run id: the latest run. The key of one run starts with it, so both go together. */
export const setupQueryKey = (userId: string, runId?: string) =>
	["setup-agent", userId, ...(runId ? [runId] : [])] as const;

const RUNNING_MS = 2_000;
const IDLE_MS = 15_000;

export function setupQuery(
	userId: string,
	previous: () => SetupSnapshot | undefined,
	runId?: string,
) {
	return queryOptions({
		queryKey: setupQueryKey(userId, runId),
		queryFn: ({ signal }) => readSetup(previous(), signal, runId),
		retry: false,
		staleTime: 0,
		refetchInterval: (query) => {
			// Keep looking after a run ends: another tab or person may start the next one.
			const status = query.state.data?.view?.run.status;
			return status === "running" || status === "undoing"
				? RUNNING_MS
				: IDLE_MS;
		},
	});
}

/** Post one command. Callers must not put a key in a mutation cache, state or a log. */
export async function sendSetup(
	command: SetupCommand,
	startedBy?: PrivateSnapshotReadToken,
): Promise<SetupReply> {
	const body = await sessionRequest<unknown>(
		agentPath,
		command,
		undefined,
		startedBy,
	);
	if (!record(body)) throw new Error("Invalid setup response");
	return {
		view: parseView(body.view ?? null),
		...(record(body.report) && {
			report: body.report as unknown as UndoReport,
		}),
		...(typeof body.notice === "string" && { notice: body.notice }),
	};
}

/** Whether a request got no answer: fetch then rejects with a TypeError, or the time ran out. */
export const isUnreachable = (reason: unknown): boolean =>
	reason instanceof TypeError ||
	(reason instanceof DOMException && reason.name === "TimeoutError");

/** The server's fixed reason for a refusal, or null when the hub could not be reached. */
export async function refusal(
	reason: unknown,
): Promise<{ error: string; problem?: string; cidr?: string } | null> {
	if (
		isOfflineWriteBlockedError(reason) ||
		reason instanceof SessionChangedError
	)
		return { error: reason.message };
	if (isUnreachable(reason)) return null;
	if (!(reason instanceof Response))
		return { error: "The hub sent an answer this page could not read." };
	const body: unknown = await reason.json().catch(() => null);
	if (!record(body) || typeof body.error !== "string")
		return { error: "The hub refused the request." };
	return {
		error: body.error,
		...(typeof body.problem === "string" && { problem: body.problem }),
		...(typeof body.cidr === "string" && { cidr: body.cidr }),
	};
}
