import { ArrowUp, ListTree, Sparkles } from "lucide-react";
import { useId, useState } from "react";
import type { AssistantReport } from "#/lib/actions/assistant-changes";
import type { CuratorSummary as CuratorSummaryModel } from "#/lib/curator/types";
import { shownText } from "#/lib/discovery/text";
import { sessionFetch } from "#/lib/owner-request";
import type {
	Briefing as BriefingModel,
	Finding,
	Severity,
} from "#/lib/routines/catalog";
import type { FindingEvidence } from "#/lib/routines/evidence";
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

export const severityLabel: Record<Severity, string> = {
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
	const panel = useId();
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
				aria-controls={panel}
				onClick={() => void toggle()}
			>
				<ListTree aria-hidden /> {open ? "Hide evidence" : "Show evidence"}
			</Button>
			<div id={panel} hidden={!open}>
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
				{state.status === "open" && (
					<EvidenceDetails evidence={state.evidence} />
				)}
			</div>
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
	const shown = (text: string) => shownText(text, 240);
	return (
		<dl className="finding-evidence-list hub-caption">
			<dt>Source</dt>
			<dd>
				{sources.length
					? sources.map((source) => (
							<span key={source.providerId} className="block">
								{shown(source.name)} · {source.freshness}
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
						{shown(observed.name)} · {shown(observed.status)}
						{observed.progress !== undefined && ` · ${observed.progress}%`}
					</dd>
				</>
			)}
			<dt>Linked</dt>
			<dd>
				{links.length
					? links.map((link) => (
							<span key={`${link.type}:${link.id}`} className="block">
								{shown(link.name)} ·{" "}
								{link.certainty === "exact" ? "Exact" : "Possible"}:{" "}
								{shown(link.reason)}
							</span>
						))
					: "Nothing in the inventory"}
			</dd>
			<dt>Unknown</dt>
			<dd>
				{unknowns.length
					? unknowns.map((entry) => (
							<span key={entry} className="block">
								{shown(entry)}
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
								{shown(note.title)}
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
						{text} · {shownText(target, 160)} · {relativeTime(at)}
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
