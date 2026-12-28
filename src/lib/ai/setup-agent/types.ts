/**
 * Setup agent contract (T173). Browser-safe: types and constants only.
 * The server assigns every tier, actor and target; the model never supplies them.
 */
import type { Driver } from "#/lib/adapters/providers";
import type { HomeKind } from "#/lib/discovery/self-description";
import type { Relation } from "#/lib/topology/relations";

/** Code drives the phases in this order; the model decides only within a phase. */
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
/** Ranges the owner allowed, with when each exact range was confirmed (ISO time). */
export interface SetupScope {
	ranges: string[];
	ownerConfirmedWide: boolean;
	confirmedAt: Record<string, string>;
}

export type SetupPhase = (typeof setupPhases)[number];

/** Authority tiers from the autonomous setup design. Fixed per tool by the server. */
export type Tier = "observe" | "ancharr" | "external" | "owner";

export type RunStatus =
	| "running"
	| "paused"
	| "cancelled"
	| "completed"
	| "failed"
	/** An owner undo is in progress; nothing else may act on the run. */
	| "undoing"
	/** The owner undid the whole run: finished, and it cannot resume. */
	| "undone";

/** Why a run stopped making progress; fixed text. */
export type PauseReason =
	| "owner"
	| "budget"
	| "restart"
	/** Discovery suspected intrusion prevention; the owner picks the pace to continue. */
	| "ips"
	/** Knowledge could not open; the run's error holds the fixed owner text. */
	| "knowledge"
	/** A range is no longer approved, or is excepted; the run's error holds the fixed owner text. */
	| "range"
	/** Who started the run is no longer an administrator; one who resumes it takes it over. */
	| "starter";

export type SetupPace = "normal" | "slow";

export interface SetupBudget {
	/** Model turns plus tool calls. Replaces the old six-iteration chat limit. */
	maxSteps: number;
	/** Prompt plus completion tokens across the run. */
	maxTokens: number;
	/** Active wall-clock time; paused time does not count. */
	maxDurationMs: number;
}

export interface BudgetUsage {
	steps: number;
	tokens: number;
	activeMs: number;
}

export const defaultSetupBudget: SetupBudget = {
	maxSteps: 400,
	maxTokens: 400_000,
	maxDurationMs: 60 * 60_000,
};

export interface SetupRun {
	id: string;
	userId: string;
	status: RunStatus;
	phase: SetupPhase;
	pauseReason: PauseReason | null;
	scope: SetupScope;
	budget: SetupBudget;
	usage: BudgetUsage;
	/** Whether a checked model was available when the phase ran. */
	model: boolean;
	pace: SetupPace;
	/** The owner picked the pace after an intrusion-prevention pause. */
	paceConfirmed: boolean;
	/** Last real progress (a host scanned, a phase done, a change, an owner action); for stall warnings. */
	progressAt: string | null;
	createdAt: string;
	updatedAt: string;
	finishedAt: string | null;
	/** Fixed text only. */
	error: string | null;
}

/** One line of the list of setups. */
export type SetupRunSummary = Pick<
	SetupRun,
	"id" | "status" | "createdAt" | "finishedAt"
> & { ranges: string[] };

export type WorkKind = "candidate" | "lead" | "assessment" | "connection";
export type WorkStatus = "open" | "waiting" | "done" | "skipped";

/** One entry of the persistent work list: a candidate, an open lead or an assessment. */
export interface WorkItem {
	id: string;
	runId: string;
	kind: WorkKind;
	status: WorkStatus;
	/** Address and port for scoped targets; null for assessments. */
	ip: string | null;
	port: number | null;
	driver: Driver | null;
	/** Fixed label or capped untrusted text, always rendered as data. */
	label: string;
	confidence: number;
	/** Server-owned detail, such as the provider id once connected. */
	detail: Record<string, unknown>;
	updatedAt: string;
}

/** One name the owner gave a found device or service, and the press that gave it. */
export interface GivenName {
	/** The run of that one change, which can be undone alone. Newer ones sort later. */
	batch: string;
	name: string;
	/** Undoing it was refused, because the record changed since. */
	kept?: true;
}

/** Every name given in the run, oldest first. Several people can have named the same one. */
export const givenNames = ({ detail }: Pick<WorkItem, "detail">) =>
	(detail.names ?? []) as GivenName[];

export interface QuestionChoice {
	id: string;
	label: string;
}

export type QuestionKind = "choice" | "credential" | "scope" | "consent";

/** Owner questions are batched, specific and answerable with a choice plus free text. */
export interface SetupQuestion {
	id: string;
	runId: string;
	batch: number;
	kind: QuestionKind;
	/** Fixed text built by the server, or model text marked as such. */
	prompt: string;
	choices: QuestionChoice[];
	allowText: boolean;
	/** Fixed server label for what the free text is for; free text is accepted only with one. */
	textPurpose: string | null;
	/** The work item this unblocks; unrelated work never waits for it. */
	workId: string | null;
	status: "open" | "answered" | "dismissed";
	/** Choice id and free text. Credential answers hold only a reference. */
	answer: { choice: string | null; text: string | null } | null;
	/** Text a device reported, kept apart from the prompt so it can be quoted and labelled. */
	reported: { text: string; source: string } | null;
	/** Server-owned facts for a key request; never text from the network or the model. */
	credential: {
		driver: Driver;
		origin: string;
		tlsKeySha256: string | null;
		previousOrigin: string | null;
		/** Set when the device at this origin now shows another key than the earlier card. */
		previousTlsKeySha256?: string | null;
		/** Other addresses with the same product, found in this run or already connected. */
		sameProductAt?: string[];
	} | null;
	createdAt: string;
}

export type SetupEventType =
	| "phase"
	| "status"
	| "tool"
	| "denied"
	| "found"
	| "change"
	| "question"
	| "note"
	| "undo"
	| "budget";

/** Events never carry credentials. Network text appears only as capped untrusted data. */
export interface SetupEvent {
	seq: number;
	runId: string;
	type: SetupEventType;
	phase: SetupPhase;
	text: string;
	data: Record<string, unknown>;
	at: string;
}

export type ChangeKind =
	| "host"
	| "service"
	| "fact"
	| "link"
	| "network"
	| "provider"
	| "routine"
	| "check";

/** One change a run made in Ancharr's own state, with what undo needs. */
export interface SetupChange {
	id: string;
	runId: string;
	kind: ChangeKind;
	target: string;
	before: unknown;
	after: unknown;
	jobId: string | null;
	/**
	 * intent: about to be applied, settled on resume. failed: an intent that did not apply.
	 * held: it waits for the owner's approval, as Ancharr's rules require; nothing applied.
	 * Once the owner decides its job, a held change reads as approved (applied by the owner, and
	 * the owner's: a run's undo leaves it), declined, or failed with the job's own words in
	 * jobStatus. One that a run's undo withdrew reads as undone. A held connection reads as manual once one to the same service and address exists.
	 */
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
	/** The job's own status, only on a held change whose job is decided. */
	jobStatus?: string;
	at: string;
}

/** Confidence at or above which an identification counts as sure, for the hub and on the screen. */
export const ACCEPT_CONFIDENCE = 0.6;

/** What setup waits on the owner for: a held change whose job is still pending. */
export const waitsForOwnerDecision = (
	change: Pick<SetupChange, "status" | "jobId">,
): boolean => change.status === "held" && change.jobId !== null;

/** What a record is called now, by the reference changes and conclusions use for it. */
export interface RecordName {
	ref: string;
	name: string;
	/** Where a device or service is; null for anything else. */
	address: string | null;
	/** False while only an agent wrote it: its name can then be network text. */
	confirmed: boolean;
}

/** A device that answered this run's scans, with what is known about it so far. */
export interface SeenDevice {
	ip: string;
	/** When the saved scan heard this address, or when that scan started. */
	seenAt?: string;
	/** The scan asked it what it is. Older versions never did. */
	asked?: true;
	/** What the home's servers call it, or else the device itself. */
	knownAs?: string;
	/** That name is only the device's own. */
	ownName?: true;
	/** What the device says it is: its own claim, not confirmed. */
	says?: { kind?: HomeKind; product?: string };
	/** Its record. */
	device?: { id: string; name: string; confirmed: boolean };
}

export interface RunView {
	devices: SeenDevice[];
	run: SetupRun;
	work: WorkItem[];
	questions: SetupQuestion[];
	changes: SetupChange[];
	events: SetupEvent[];
	/** External changes for one owner approval; never executed by the agent. */
	plans: ExternalPlanItem[];
	/** Covers the exact previews shown; approval is refused when they differ. */
	planHash: string | null;
	progress: { hostsDone: number; hostsTotal: number } | null;
	/** The lines of the network map between recorded hosts and services. */
	relations: Relation[];
	records: RecordName[];
}

export type ExternalSystem = "dns" | "proxy" | "tailscale";

export interface ExternalPlanItem {
	id: string;
	runId: string;
	system: ExternalSystem;
	/** Fixed summary built by the server from validated fields. */
	summary: string;
	/** The existing journaled action that runs it, or null for a manual step. */
	action: string | null;
	/** That action's exact preview input. */
	input: unknown;
	/** From the action's own preview, not from the model. */
	before: unknown;
	after: unknown;
	revision: string | null;
	status:
		| "proposed"
		| "approved"
		| "rejected"
		/** Claimed by one approval and running now. */
		| "applying"
		| "applied"
		| "failed"
		/** The action could not confirm the outcome; reason holds its guidance. */
		| "unverified"
		| "manual";
	/** Fixed text: why it failed or why it is a manual step. */
	reason: string | null;
	/** What the owner can pick on the plan card, and what is picked. Null for manual steps. */
	options: PlanOptions | null;
	/** What is picked now: the server's preselection or the owner's choice. */
	chosen: PlanChosen;
	/** The exact device name the owner types to approve a Tailscale tag. Network text. */
	confirmDevice: string | null;
	/** Every id the action needs is chosen; only ready items are previewed and approved. */
	ready: boolean;
	/** One fixed line to show with the change, such as that the app can run programs. */
	note?: string;
}

/** A choice read from another system. Its label is network text. */
export interface PlanChoice<T extends string | number = string> {
	id: T;
	label: { untrusted: true; text: string };
	/** DNS servers only: whether this server hosts the zone. */
	authoritative?: boolean;
}

export interface PlanOptions {
	dnsProviders?: PlanChoice[];
	proxyProviders?: PlanChoice[];
	accessLists?: PlanChoice<number>[];
	certificates?: PlanChoice<number>[];
	/** Tailscale connections to choose from; device ids mean something only within one. */
	tailscaleProviders?: PlanChoice[];
	/** Tailscale devices that may be this host. */
	devices?: PlanChoice[];
	/** The exact device name the owner must type to approve a Tailscale tag. */
	confirmDevice?: string;
	chosen: PlanChosen;
	/** Picks the owner made; the server never replaces these. */
	ownerPicked?: string[];
}

export interface PlanChosen {
	dnsProviderId?: string;
	proxyProviderId?: string;
	accessListId?: number;
	certificateId?: number;
	tailscaleProviderId?: string;
	nodeId?: string;
}
