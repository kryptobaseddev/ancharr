import {
	Archive,
	Box,
	HardDrive,
	House,
	type LucideIcon,
	MessageSquareText,
	Network,
	Play,
	ShieldCheck,
	Workflow,
} from "lucide-react";
import { useState } from "react";
import {
	type HubReview,
	type ReviewArea,
	type ReviewAreaId,
	type ReviewGap,
	type ReviewItem,
	reviewAreas,
} from "#/lib/routines/review";
import {
	AssistantLines,
	askWithFinding,
	briefingCaption,
	FindingEvidencePanel,
	friendlySource,
	relativeTime,
} from "./briefing";
import { Checkups } from "./checkups";
import { CuratorSummary } from "./curator-summary";
import type { NavAccess } from "./hub-navigation";
import { KnowledgeNoticeLine } from "./knowledge-notices";
import { HeaderAction, PageActions } from "./page-header";
import { ProxyQuestion } from "./proxy-question";
import { AcknowledgeButton, itemAction, SeverityIcon } from "./review-strip";
import type { useRoutines } from "./routines";
import { Button } from "./ui/button";

const areaIcons: Record<ReviewAreaId, LucideIcon> = {
	network: Network,
	storage: HardDrive,
	apps: Box,
	backups: Archive,
	security: ShieldCheck,
	smart: House,
};

const areaBadges: Record<
	ReviewArea["status"],
	{ tone: string; label: (open: number) => string }
> = {
	critical: { tone: "critical", label: (open) => `${open} to look at` },
	attention: { tone: "", label: (open) => `${open} to look at` },
	note: { tone: "muted", label: (open) => `${open} to read` },
	partial: { tone: "muted", label: () => "Partly checked" },
	unknown: { tone: "muted", label: () => "Not checked" },
	good: { tone: "ok", label: () => "Good" },
};

const gapLabels: Record<ReviewGap["state"], string> = {
	"not-run": "No current result",
	off: "Turned off",
	partial: "Partly covered",
	stale: "Out of date",
	unavailable: "Unavailable",
	"not-covered": "Not set up",
};

/** So many items show at first. The rest open on demand. */
const firstItems = 10;

function AreaCard({ area }: { area: ReviewArea }) {
	const Icon = areaIcons[area.id];
	const { tone, label } = areaBadges[area.status];
	return (
		<li className="review-area" data-status={area.status}>
			<div className="review-area-head">
				<Icon aria-hidden />
				<h3>{area.label}</h3>
				<span className={`routine-badge ${tone}`}>{label(area.open)}</span>
			</div>
			<p className="hub-caption">{area.detail}</p>
		</li>
	);
}

function Item({
	item,
	access,
	sample,
	canManage,
	busy,
	onAsk,
	onAcknowledge,
}: {
	item: ReviewItem;
	access: NavAccess;
	sample: boolean;
	canManage: boolean;
	busy?: boolean;
	onAsk?: (question: string) => void;
	onAcknowledge: (item: ReviewItem) => void;
}) {
	const action = item.condition === "open" && itemAction(item, access);
	const { ask } = item;
	return (
		<li className="review-row">
			<SeverityIcon severity={item.severity} />
			<div className="min-w-0 flex-1">
				<h3 className="finding-title">{item.title}</h3>
				{item.detail && (
					<p className="hub-caption">{friendlySource(item.detail)}</p>
				)}
				<dl className="review-facts hub-caption">
					<div>
						<dt>State</dt>
						<dd>
							{item.condition === "open"
								? `Open${item.firstSeen ? `, first seen ${relativeTime(item.firstSeen)}` : ""}`
								: `Solved ${relativeTime(item.resolvedAt)}`}
						</dd>
					</div>
					<div>
						<dt>Your response</dt>
						<dd>
							{item.response === "acknowledged" ? "You said “Got it”" : "None"}
						</dd>
					</div>
					<div>
						<dt>Found by</dt>
						<dd>
							{item.foundBy}
							{item.area && ` · ${reviewAreas[item.area]}`}
						</dd>
					</div>
					{item.evidence.length > 0 && (
						<div>
							<dt>Based on</dt>
							<dd>
								{item.evidence.map(({ name, freshness, checkedAt }) => (
									<span key={`${name}|${checkedAt}`} className="block">
										{name} · {freshness} ·{" "}
										{checkedAt ? relativeTime(checkedAt) : "time not known"}
									</span>
								))}
							</dd>
						</div>
					)}
					{item.unknowns.length > 0 && (
						<div>
							<dt>Not known</dt>
							<dd>
								{item.unknowns.map((text) => (
									<span key={text} className="block">
										{text}
									</span>
								))}
							</dd>
						</div>
					)}
					{item.suggestion && item.condition === "open" && (
						<div>
							<dt>What you can do</dt>
							<dd>{item.suggestion}</dd>
						</div>
					)}
				</dl>
				{item.condition === "open" && (
					<div className="review-actions">
						{item.page === "review" && action ? (
							// Already on this page: the answer is given in the part below.
							<Button
								variant="outline"
								className="h-11"
								aria-label={`Answer: ${item.title}`}
								onClick={() => {
									const part = document.getElementById("review-questions");
									part?.scrollIntoView({ block: "start" });
									part?.focus({ preventScroll: true });
								}}
							>
								Answer
							</Button>
						) : (
							action && (
								<Button asChild variant="outline" className="h-11">
									<a
										href={action.href}
										aria-label={`${action.label}: ${item.title}`}
									>
										{action.label}
									</a>
								</Button>
							)
						)}
						{onAsk && ask && (
							<Button
								variant="ghost"
								className="h-11"
								aria-label={`Ask about ${item.title}`}
								onClick={() =>
									onAsk(askWithFinding({ ask, fingerprint: item.id }))
								}
							>
								<MessageSquareText aria-hidden /> Ask
							</Button>
						)}
						{canManage && (
							<AcknowledgeButton
								item={item}
								busy={busy}
								onAcknowledge={onAcknowledge}
							/>
						)}
					</div>
				)}
				{!sample && item.source === "finding" && (
					<FindingEvidencePanel fingerprint={item.id} />
				)}
			</div>
		</li>
	);
}

function openText(review: HubReview): string {
	if (review.status === "clear")
		return "Nothing is open, and every check that is turned on has run.";
	return review.checkedAt
		? "Nothing is open in what was checked. See below what was not checked."
		: "No check has run yet, so nothing is known.";
}

/** The state of the home as a whole: by area, item by item, with what was not checked and the history. */
export function ReviewPage({
	model,
	sample,
	access,
	onAsk,
	onRun,
	onAcknowledge,
}: {
	model: ReturnType<typeof useRoutines>;
	sample: boolean;
	access: NavAccess;
	onAsk?: (question: string) => void;
	onRun: () => void;
	onAcknowledge: (item: ReviewItem) => void;
}) {
	const [all, setAll] = useState(false);
	const { data, busy, notice, failed, retrying, retry } = model;
	const review = data?.review;
	const problem = notice || (failed && "The review could not load.");
	const status = (
		<>
			{problem && (
				<output className="block text-sm text-(--ancharr-warning)">
					{problem}
				</output>
			)}
			{failed && (
				<Button
					variant="outline"
					className="h-11"
					aria-busy={retrying || undefined}
					onClick={() => !retrying && retry()}
				>
					{retrying ? "Trying again…" : "Try again"}
				</Button>
			)}
		</>
	);
	if (!data || !review)
		return (
			<section className="hub-card space-y-3" aria-busy={!failed || undefined}>
				{failed ? status : <p className="hub-caption">Loading the review…</p>}
			</section>
		);
	const { briefing } = data;
	const canManage = !sample && data.canManage;
	const items = all ? review.items : review.items.slice(0, firstItems);
	const rest = review.items.length - items.length;
	const item = (entry: ReviewItem) => (
		<Item
			key={entry.id}
			item={entry}
			access={access}
			sample={sample}
			canManage={canManage}
			busy={busy}
			onAsk={onAsk}
			onAcknowledge={onAcknowledge}
		/>
	);
	return (
		<div className="review-page">
			<div className="review-head">
				<div>
					{sample && (
						<p>
							<span className="routine-badge sample">Example data</span>
						</p>
					)}
					<p className="review-headline">{review.headline}</p>
					<p className="hub-caption">{briefingCaption(briefing)}</p>
				</div>
				<div className="review-actions">
					{canManage && (
						<PageActions>
							<HeaderAction
								icon={<Play aria-hidden />}
								label={busy ? "Checking…" : "Check now"}
								aria-busy={busy || undefined}
								onClick={() => !busy && onRun()}
							/>
						</PageActions>
					)}
					<Button asChild variant="ghost" className="h-11">
						<a href="#routines">
							<Workflow aria-hidden /> Routines
						</a>
					</Button>
				</div>
			</div>
			{status}

			<section aria-labelledby="review-areas">
				<h2 id="review-areas" className="hub-heading">
					By area
				</h2>
				<ul className="review-areas">
					{review.areas.map((area) => (
						<AreaCard key={area.id} area={area} />
					))}
				</ul>
			</section>

			<section aria-labelledby="review-open">
				<h2 id="review-open" className="hub-heading">
					Needs you
				</h2>
				{items.length ? (
					<ul className="review-list hub-card">{items.map(item)}</ul>
				) : (
					<p className="hub-card">{openText(review)}</p>
				)}
				{rest > 0 && (
					<Button variant="ghost" className="h-11" onClick={() => setAll(true)}>
						Show {rest} more
					</Button>
				)}
				{review.omitted > 0 && (
					<p className="hub-caption">
						{review.omitted} more open items are counted but not listed. The
						most severe come first.
					</p>
				)}
			</section>

			{!sample && (
				<section
					id="review-questions"
					tabIndex={-1}
					aria-label="Questions and changes"
					className="space-y-3"
				>
					{canManage && <ProxyQuestion />}
					{canManage && <KnowledgeNoticeLine />}
					<AssistantLines report={briefing.assistant} />
					{briefing.changes && (
						<div className="hub-card">
							<CuratorSummary
								summary={briefing.changes}
								canManage={canManage}
							/>
						</div>
					)}
				</section>
			)}

			<section aria-labelledby="review-gaps">
				<h2 id="review-gaps" className="hub-heading">
					What was not checked
				</h2>
				{review.notChecked.length ? (
					<ul className="review-list hub-card">
						{review.notChecked.map(
							({ id, name, area, state, why, checkedAt }) => (
								<li key={id} className="review-gap">
									<p className="finding-title">{name}</p>
									<p className="hub-caption">
										{gapLabels[state]}
										{area && ` · ${reviewAreas[area]}`}
										{checkedAt && ` · last known ${relativeTime(checkedAt)}`}
									</p>
									<p className="hub-caption">{friendlySource(why)}</p>
								</li>
							),
						)}
					</ul>
				) : (
					<p className="hub-card">Every source and every check was covered.</p>
				)}
			</section>

			{review.resolved.length > 0 && (
				<details className="hub-card">
					<summary className="min-h-11 cursor-pointer content-center">
						Solved lately ({review.resolved.length})
					</summary>
					<ul className="review-list">{review.resolved.map(item)}</ul>
				</details>
			)}

			<Checkups model={model} manage={canManage} />
		</div>
	);
}
