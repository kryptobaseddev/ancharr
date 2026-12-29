import {
	ArrowUp,
	CircleAlert,
	CircleCheck,
	Inbox,
	ListTree,
	MessageSquareText,
	Play,
	ShieldAlert,
	Sparkles,
	Workflow,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AssistantReport } from "#/lib/actions/assistant-changes";
import type { CuratorSummary as CuratorSummaryModel } from "#/lib/curator/types";
import { sessionFetch } from "#/lib/owner-request";
import type {
	Briefing as BriefingModel,
	Finding,
	Severity,
} from "#/lib/routines/catalog";
import type { FindingEvidence } from "#/lib/routines/evidence";
import { CuratorSummary } from "./curator-summary";
import { connectionHash } from "./hub-navigation";
import { KnowledgeNoticeLine } from "./knowledge-notices";
import { ProxyQuestion } from "./proxy-question";
import { Button } from "./ui/button";

export type BriefingFinding = Finding & {
	acknowledged?: boolean;
	firstSeen?: string;
};

export interface BriefingView extends Omit<BriefingModel, "findings"> {
	findings: BriefingFinding[];
	lastRunAt: string | null;
	approvals: number;
	routines: { enabled: number; total: number };
	changes?: CuratorSummaryModel;
	assistant?: AssistantReport;
}

const severityLabel: Record<Severity, string> = {
	critical: "Critical",
	warning: "Warning",
	info: "Note",
};

const isoStamp = /\b(?:check )?at (\d{4}-\d\d-\d\dT[\d:.]+Z)/g;

/** Show "checked 5 min ago" instead of raw ISO stamps in finding sources. */
export function friendlySource(source: string, now = Date.now()): string {
	return source.replace(
		isoStamp,
		(_match, iso: string) => `checked ${relativeTime(iso, now)}`,
	);
}

export function relativeTime(iso: string | null, now = Date.now()): string {
	if (!iso) return "not yet";
	const minutes = Math.round((now - Date.parse(iso)) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} days ago`;
}

/** The run line under the headline; never implies a check that has not happened. */
export function briefingCaption(
	briefing: Pick<BriefingView, "routines" | "lastRunAt">,
): string {
	const { enabled, total } = briefing.routines;
	const run = briefing.lastRunAt
		? `last run ${relativeTime(briefing.lastRunAt)}`
		: "not run yet";
	return `${enabled} of ${total} routines on · ${run} · runs locally, no AI key needed`;
}

/** No findings means different things before anything was checked and after a clean run. */
export function emptyBriefingText(
	briefing: Pick<BriefingView, "status" | "lastRunAt" | "storage">,
): string {
	if (briefing.storage?.length)
		return briefing.lastRunAt
			? "Nothing else needs you in what the routines have checked so far."
			: "No routine has run yet, so nothing else is known. Run checks, or wait for the next scheduled run.";
	if (briefing.status !== "unchecked")
		return "Nothing needs you right now. The last run found no problems in your connections, storage or inventory.";
	return briefing.lastRunAt
		? "There is nothing to check yet. Connect a source or add a device, and routines will report on it."
		: "No routine has run yet, so there is nothing to report. Run checks, or wait for the next scheduled run.";
}

/** Hub AI can look the finding up with finding_evidence when the question names it. */
export function askWithFinding(item: Pick<Finding, "ask" | "fingerprint">) {
	return `${item.ask} (Finding ${item.fingerprint})`;
}

type EvidenceView = Omit<FindingEvidence, "proposal">;

/** Read-only evidence for one finding, loaded only when the owner asks for it. */
export function FindingEvidencePanel({
	fingerprint,
	load = loadEvidence,
}: {
	fingerprint: string;
	load?: (fingerprint: string) => Promise<EvidenceView>;
}) {
	const [state, setState] = useState<
		| { status: "closed" | "loading" | "failed" }
		| { status: "open"; evidence: EvidenceView }
	>({ status: "closed" });
	const open = state.status !== "closed";
	async function toggle() {
		if (open) return setState({ status: "closed" });
		setState({ status: "loading" });
		try {
			setState({ status: "open", evidence: await load(fingerprint) });
		} catch {
			setState({ status: "failed" });
		}
	}
	return (
		<div className="finding-evidence">
			<Button
				variant="ghost"
				size="sm"
				className="h-11"
				aria-expanded={open}
				onClick={() => void toggle()}
			>
				<ListTree aria-hidden /> {open ? "Hide evidence" : "Show evidence"}
			</Button>
			{state.status === "loading" && (
				<p className="hub-caption" aria-live="polite">
					Loading evidence…
				</p>
			)}
			{state.status === "failed" && (
				<p role="alert" className="hub-caption text-(--ancharr-warning)">
					Could not load the evidence. The finding may have been cleared; run
					the checks again.
				</p>
			)}
			{state.status === "open" && <EvidenceDetails evidence={state.evidence} />}
		</div>
	);
}

async function loadEvidence(fingerprint: string): Promise<EvidenceView> {
	const response = await sessionFetch(
		`/api/routines?evidence=${encodeURIComponent(fingerprint)}`,
		{ credentials: "same-origin", cache: "no-store", redirect: "error" },
	);
	if (!response.ok) throw response;
	return ((await response.json()) as { evidence: EvidenceView }).evidence;
}

export function EvidenceDetails({ evidence }: { evidence: EvidenceView }) {
	const { sources, observed, links, unknowns, notes } = evidence;
	return (
		<dl className="finding-evidence-list hub-caption">
			<dt>Source</dt>
			<dd>
				{sources.length
					? sources.map((source) => (
							<span key={source.providerId} className="block">
								{source.name} · {source.freshness}
								{source.checkedAt &&
									` · checked ${relativeTime(source.checkedAt)}`}
							</span>
						))
					: "Saved inventory and journal"}
			</dd>
			{observed && (
				<>
					<dt>Reported</dt>
					<dd>
						{observed.name} · {observed.status}
						{observed.progress !== undefined && ` · ${observed.progress}%`}
					</dd>
				</>
			)}
			<dt>Linked</dt>
			<dd>
				{links.length
					? links.map((link) => (
							<span key={`${link.type}:${link.id}`} className="block">
								{link.name} ·{" "}
								{link.certainty === "exact" ? "Exact" : "Possible"}:{" "}
								{link.reason}
							</span>
						))
					: "Nothing in the inventory"}
			</dd>
			<dt>Unknown</dt>
			<dd>
				{unknowns.length
					? unknowns.map((entry) => (
							<span key={entry} className="block">
								{entry}
							</span>
						))
					: "Nothing noted"}
			</dd>
			{notes.length > 0 && (
				<>
					<dt>Recorded notes</dt>
					<dd>
						{notes.map((note) => (
							<span key={note.slug} className="block">
								{note.title}
							</span>
						))}
					</dd>
				</>
			)}
		</dl>
	);
}

/** The always-available question bar. Drafts go to Hub AI; nothing is sent until the owner sends it there. */
export function AskBar({
	onAsk,
	placeholder = "Ask Ancharr about your home hub",
}: {
	onAsk: (question: string) => void;
	placeholder?: string;
}) {
	const [question, setQuestion] = useState("");
	return (
		<form
			className="ask-bar"
			onSubmit={(event) => {
				event.preventDefault();
				if (!question.trim()) return;
				onAsk(question.trim());
				setQuestion("");
			}}
		>
			<Sparkles aria-hidden className="ask-bar-icon" />
			<input
				aria-label="Ask Ancharr"
				placeholder={placeholder}
				value={question}
				maxLength={500}
				onChange={(event) => setQuestion(event.target.value)}
			/>
			<button type="submit" aria-label="Ask">
				<ArrowUp aria-hidden />
			</button>
		</form>
	);
}

function StatusIcon({ status }: { status: BriefingModel["status"] }) {
	if (status === "clear") return <CircleCheck aria-hidden />;
	if (status === "critical") return <ShieldAlert aria-hidden />;
	if (status === "unchecked") return <Inbox aria-hidden />;
	return <CircleAlert aria-hidden />;
}

/** What the assistant changed without asking, so nothing it does goes unseen. */
export function AssistantLines({ report }: { report?: AssistantReport }) {
	if (!report || (!report.total && !report.limit)) return null;
	const { changes, total, limit } = report;
	return (
		<details className="hub-card">
			<summary className="min-h-11 cursor-pointer">
				The assistant made {total} {total === 1 ? "change" : "changes"} in the
				last day
			</summary>
			{limit && <p className="hub-caption text-(--ancharr-warning)">{limit}</p>}
			<ul className="hub-caption mt-2 space-y-1 wrap-anywhere">
				{changes.map(({ id, text, target, at }) => (
					<li key={id}>
						{text} · {target} · {relativeTime(at)}
					</li>
				))}
				{total > changes.length && <li>and {total - changes.length} more</li>}
			</ul>
			<p className="hub-caption mt-2">
				Undo them in Hub AI. A noted preference has no undo: change or delete it
				on the Knowledge page, under What the assistant remembers.
			</p>
		</details>
	);
}

function ApprovalsText({ count }: { count: number }) {
	return (
		<>
			<Inbox aria-hidden />
			<span>
				<strong>
					{count} proposed {count === 1 ? "change waits" : "changes wait"} for
					your approval
				</strong>
				<span className="hub-caption block">
					Review the exact plan before anything runs
				</span>
			</span>
		</>
	);
}

/**
 * The briefing home: what Ancharr's routines found, where it came from, and
 * what is waiting for the owner. It works the same with or without an AI key.
 */
export function Briefing({
	briefing,
	sample,
	canManage,
	busy,
	notice,
	onAsk,
	onRun,
	onAcknowledge,
	onApprovals,
	onRoutines,
	onRetry,
	retrying,
	limit = 6,
}: {
	briefing?: BriefingView;
	sample: boolean;
	canManage: boolean;
	busy?: boolean;
	notice?: string;
	onAsk?: (question: string) => void;
	onRun?: () => void;
	onAcknowledge?: (finding: BriefingFinding) => void;
	onApprovals?: () => void;
	onRoutines: () => void;
	onRetry?: () => void;
	/** The failed load is being fetched again: the notice and the retry control stay where they are. */
	retrying?: boolean;
	limit?: number;
}) {
	const headline = useRef<HTMLHeadingElement>(null);
	const retryHadFocus = useRef(false);
	// The retry control leaves with the failed card. Note whether keyboard focus was on it then.
	const watchRetry = useCallback((node: HTMLButtonElement | null) => {
		if (!node) return;
		return () => {
			retryHadFocus.current = node.ownerDocument.activeElement === node;
		};
	}, []);
	// A briefing that replaces a focused retry control takes the focus, so it is not dropped.
	useEffect(() => {
		if (retryHadFocus.current && briefing) headline.current?.focus();
		retryHadFocus.current = false;
	});
	if (!briefing)
		return (
			<section className="hub-card briefing" aria-busy={!notice || undefined}>
				{notice ? (
					<>
						<output className="block px-1 text-sm text-(--ancharr-warning)">
							{notice}
						</output>
						{onRetry && (
							<Button
								ref={watchRetry}
								variant="outline"
								className="h-11"
								aria-busy={retrying || undefined}
								onClick={() => !retrying && onRetry()}
							>
								{retrying ? "Trying again…" : "Try again"}
							</Button>
						)}
					</>
				) : (
					<p className="hub-caption">Loading the briefing…</p>
				)}
			</section>
		);
	const { storage = [] } = briefing;
	const shown = briefing.findings.slice(0, limit);
	const more = briefing.findings.length - shown.length;
	return (
		<section
			className={`briefing briefing-${briefing.status}`}
			aria-labelledby="briefing-title"
		>
			<div className="briefing-hero">
				<span className="briefing-orb" aria-hidden>
					<StatusIcon status={briefing.status} />
				</span>
				<div className="min-w-0 flex-1">
					<p className="briefing-eyebrow">
						{sample ? "Sample briefing · Example records only" : "Hub briefing"}
					</p>
					<h2
						id="briefing-title"
						ref={headline}
						tabIndex={-1}
						className="briefing-headline"
					>
						{briefing.headline}
					</h2>
					<p className="hub-caption">{briefingCaption(briefing)}</p>
				</div>
				<div className="briefing-actions">
					{canManage && onRun && (
						<Button
							variant="outline"
							className="h-11"
							aria-busy={busy || undefined}
							onClick={() => !busy && onRun()}
						>
							<Play aria-hidden /> {busy ? "Checking…" : "Run checks"}
						</Button>
					)}
					<Button variant="ghost" className="h-11" onClick={onRoutines}>
						<Workflow aria-hidden /> Routines
					</Button>
				</div>
			</div>
			{notice && (
				<output className="block px-1 text-sm text-(--ancharr-warning)">
					{notice}
				</output>
			)}
			{storage.length > 0 && (
				<ul className="space-y-1 px-1 text-sm text-(--ancharr-warning) wrap-anywhere">
					{storage.map((text) => (
						<li key={text}>{friendlySource(text)}</li>
					))}
				</ul>
			)}
			{briefing.approvals > 0 && onApprovals && (
				<button type="button" className="briefing-inbox" onClick={onApprovals}>
					<ApprovalsText count={briefing.approvals} />
				</button>
			)}
			{briefing.approvals > 0 && sample && (
				<div className="briefing-inbox">
					<ApprovalsText count={briefing.approvals} />
				</div>
			)}
			{canManage && <ProxyQuestion />}
			{canManage && <KnowledgeNoticeLine />}
			<AssistantLines report={briefing.assistant} />
			{shown.length > 0 ? (
				<ul className="briefing-findings">
					{shown.map((item) => {
						const canAck = Boolean(
							canManage &&
								onAcknowledge &&
								!item.acknowledged &&
								item.severity !== "info",
						);
						return (
							<li
								key={item.fingerprint}
								className={`finding finding-${item.severity}`}
								data-acknowledged={item.acknowledged || undefined}
							>
								<span className="finding-dot" aria-hidden />
								<div className="min-w-0 flex-1">
									<p className="finding-title">
										<span className="sr-only">
											{severityLabel[item.severity]}:{" "}
										</span>
										{item.title}
									</p>
									{item.detail && <p className="hub-caption">{item.detail}</p>}
									{canManage && item.fingerprint.endsWith(":no-schedule") && (
										<a
											className="hub-link inline-flex min-h-11 items-center"
											href={`#${connectionHash(item.subject.id)}`}
											aria-label={`Open Connections: ${item.title}`}
										>
											Open Connections
										</a>
									)}
									<p className="finding-source">
										Source · {friendlySource(item.source)}
									</p>
									{!sample && (
										<FindingEvidencePanel fingerprint={item.fingerprint} />
									)}
								</div>
								{(onAsk || canAck) && (
									<div className="finding-actions">
										{onAsk && (
											<Button
												variant="outline"
												size="sm"
												className="h-11"
												onClick={() => onAsk(askWithFinding(item))}
												aria-label={`Ask about ${item.title}`}
											>
												<MessageSquareText aria-hidden /> Ask
											</Button>
										)}
										{canAck && onAcknowledge && (
											<Button
												variant="ghost"
												size="sm"
												className="h-11"
												onClick={() => onAcknowledge(item)}
												aria-label={`Acknowledge ${item.title}`}
											>
												Got it
											</Button>
										)}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			) : (
				<p className="briefing-empty">{emptyBriefingText(briefing)}</p>
			)}
			{more > 0 && (
				<button type="button" className="hub-link px-1" onClick={onRoutines}>
					{more} more {more === 1 ? "finding" : "findings"}
				</button>
			)}
			{briefing.changes && !sample && (
				<CuratorSummary summary={briefing.changes} canManage={canManage} />
			)}
		</section>
	);
}
