import type { ReactElement } from "react";
import { planName } from "#/lib/actions/assistant-changes";

export type JobStep = { name: string; status: string };
export type Job = {
	id: string;
	target: string;
	action: string;
	actor: string;
	input: unknown;
	/** Fixed text in note says what a step on this hub really did. */
	result?: unknown;
	planHash: string;
	status: string;
	createdAt: string;
	expiresAt: string;
	steps?: JobStep[];
	canReject?: boolean;
	/** The assistant did this by itself and nothing has undone it yet. */
	canUndo?: boolean;
	/** What the owner must add on the approval card, decided by the server. */
	needs?: {
		key?: "optional" | "required";
		identity?: boolean;
		sentTo?: string;
		/** The device address a name in sentTo is bound to. */
		address?: string;
		/** The recorded device at that address, or null when none is. */
		recorded?: string | null;
		/** The address in use now, when this changes it. */
		previous?: string | null;
		deviceName?: string;
	} | null;
	/** Unconfirmed notes behind this proposal. */
	notes?: string;
	/** Set when the page named those notes with a form; otherwise the hub saw the assistant read them. */
	notesFrom?: "form";
	/** What a waiting plan would replace, read on the hub. Null when it replaces nothing. */
	current?: unknown;
	/** The hub could not read what a waiting plan would replace. */
	currentUnread?: boolean;
};
export type CatalogAction = {
	name: string;
	risk: "read" | "write";
	uiOnly: boolean;
	/** Ancharr's built-in assistant only; external MCP keys never get it. */
	hubOnly?: boolean;
};
export type Catalog = { actions: CatalogAction[]; jobs: Job[] };

/**
 * Characters a reader is not shown: those that turn text round, join or split it without a mark,
 * or tag it. Unicode's own list, so a value never reads as something else.
 */
const hidden = /\p{Default_Ignorable_Code_Point}/gu;

/** The text with every hidden character written out, and whether there was one. */
export function showHidden(text: string): { text: string; found: boolean } {
	let found = false;
	return {
		text: text.replace(hidden, (char) => {
			found = true;
			return `⟦U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟧`;
		}),
		found,
	};
}

/** Tools an MCP key may use; admin-only flows and the built-in assistant's own are excluded. */
export function agentTools(catalog: Catalog): CatalogAction[] {
	return catalog.actions.filter(
		(action) => action.uiOnly === false && !action.hubOnly,
	);
}

/**
 * Agent proposals available for owner review. UI-origin jobs, admin-only flows and
 * actions missing from the catalog keep their own reviewed flow.
 */
export function reviewableJobs(catalog: Catalog): Job[] {
	const allowed = new Set(
		catalog.actions
			.filter((action) => action.uiOnly === false && action.risk === "write")
			.map((action) => action.name),
	);
	return catalog.jobs.filter(
		(job) =>
			(job.status === "pending" || canRejectProposal(job)) &&
			agentOrigins.has(job.actor) &&
			allowed.has(job.action),
	);
}

export function approvableJobs(catalog: Catalog): Job[] {
	return reviewableJobs(catalog).filter((job) => job.status === "pending");
}

export const origins: Record<string, string> = {
	ui: "Ancharr screen",
	"hub-ai": "Hub AI",
	mcp: "MCP agent",
};
const agentOrigins = new Set(["mcp", "hub-ai"]);

/** Only the server can identify an interrupted submission with a durable receipt. */
export function canRejectProposal(job: Job) {
	return (
		job.canReject === true &&
		agentOrigins.has(job.actor) &&
		["pending", "stale", "expired", "unverified"].includes(job.status)
	);
}

export function proposalStatus(job: Job) {
	if (job.status === "pending")
		return `Expires ${new Date(job.expiresAt).toLocaleTimeString()}`;
	if (job.status === "expired")
		return "Expired. You can only reject this proposal.";
	if (job.status === "stale")
		return "The plan changed. You can only reject this proposal.";
	if (canRejectProposal(job))
		return "Submission interrupted. You can only reject this proposal.";
	return "Outcome unknown. Ancharr will not retry it. Check the result manually, then re-open the original flow to review.";
}

// The journal records a rejected proposal as a failed apply. Only a verified
// AKB review step, or the journal's own rejected approval, establishes an owner rejection.
function rejected(job: Job) {
	return (
		job.status === "failed" &&
		job.steps?.some(
			(s) =>
				(s.name === "akb" || s.name === "approval") && s.status === "rejected",
		)
	);
}

export function decisionNotice(job: Job, decision: "approve" | "reject") {
	if (job.status === "unverified" || job.status === "running")
		return `${job.target} · Outcome unknown. Check the action journal before trying again.`;
	if (decision === "reject")
		return rejected(job)
			? `${job.target} · Proposal rejected. ${job.steps?.some((s) => s.name === "akb") ? "Nothing was published." : "Nothing was changed."}`
			: "Rejection not confirmed. Check the action journal.";
	if (job.action === "kb_delete_propose" && job.status === "succeeded")
		return `${job.target} · Removed. You can undo this in Hub AI under Changes by the assistant.`;
	const note = (job.result as { note?: unknown } | null | undefined)?.note;
	return `${job.target} · ${job.status}${typeof note === "string" ? ` · ${note}` : ""}`;
}

/** Collapsed, read-only list of recent jobs; never forwarded to a model or MCP. */
export function ActionJournal({ jobs }: { jobs: Job[] }): ReactElement {
	const recent = jobs.slice(0, 20);
	return (
		<details className="hub-card">
			<summary className="min-h-11 cursor-pointer">
				Action journal · {recent.length} recent
			</summary>
			<p className="mt-2 text-sm text-muted-foreground">
				Read only. To review a change, re-open the flow that started it (Add
				device, Add service, media requests, private route or Tailscale) instead
				of retrying. When an outcome is unknown, check the device or service
				yourself before another attempt.
			</p>
			{recent.length ? (
				<ul className="mt-3 divide-y text-sm">
					{recent.map((job) => (
						<li key={job.id} className="space-y-1 py-3">
							<p>
								{planName(job.action)} · {job.target}
							</p>
							<p className="text-muted-foreground">
								#{job.id.slice(0, 8)} ·{" "}
								{rejected(job) ? "rejected" : job.status} ·{" "}
								{origins[job.actor] ?? "Other"} ·{" "}
								{new Date(job.createdAt).toLocaleString()}
							</p>
							{!rejected(job) && job.steps?.length ? (
								<p className="text-muted-foreground">
									Steps:{" "}
									{job.steps
										.map((step) => `${step.name} ${step.status}`)
										.join(", ")}
								</p>
							) : null}
							{job.status === "running" && (
								<p className="text-[var(--ancharr-warning)]">
									In progress or interrupted. Check before retrying.
								</p>
							)}
							{job.status === "unverified" && (
								<p className="text-[var(--ancharr-warning)]">
									{proposalStatus(job)}
								</p>
							)}
						</li>
					))}
				</ul>
			) : (
				<p className="mt-3 text-sm text-muted-foreground">
					No actions recorded yet.
				</p>
			)}
		</details>
	);
}
