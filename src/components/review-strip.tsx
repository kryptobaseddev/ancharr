import {
	ChevronDown,
	CircleAlert,
	CircleCheck,
	CircleHelp,
	Info,
	ShieldAlert,
} from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { HubReview, ReviewItem } from "#/lib/routines/review";
import { friendlySource, relativeTime, severityLabel } from "./briefing";
import {
	canAccessPage,
	connectionHash,
	type NavAccess,
	PAGE_LABELS,
} from "./hub-navigation";
import { useNoticeTitle } from "./knowledge-notices";
import { proxyWaits, useProxyState } from "./proxy-question";
import { Button } from "./ui/button";

/** So many items open in place. The Review page has the rest. */
const shownInPlace = 4;

const icons = { critical: ShieldAlert, warning: CircleAlert, info: Info };

/** The severity as a picture, and in words for a screen reader. */
export function SeverityIcon({
	severity,
}: {
	severity: ReviewItem["severity"];
}) {
	const Icon = icons[severity];
	return (
		<span className={`review-icon review-tone-${severity}`}>
			<Icon aria-hidden />
			<span className="sr-only">{severityLabel[severity]}</span>
		</span>
	);
}

/** Where a person can act on an item, if they may go there. */
export function itemAction(
	item: ReviewItem,
	access: NavAccess,
): { href: string; label: string } | undefined {
	if (item.id === "question:setup")
		return access.isAdmin
			? { href: "#welcome", label: "Continue setup" }
			: undefined;
	// Only an administrator can act on it, so there is nothing to answer.
	if (item.id === "approval:others") return undefined;
	if (item.page === "review") return { href: "#review", label: "Answer" };
	// The example has no plan to open.
	if (item.source === "approval" && access.sample) return undefined;
	if (!canAccessPage(item.page, access)) return undefined;
	return {
		href: `#${item.connectionId ? connectionHash(item.connectionId) : item.page}`,
		label:
			item.source === "approval"
				? "Read the plan"
				: `Open ${PAGE_LABELS[item.page]}`,
	};
}

function ActionLink({
	href,
	children,
	about,
	quiet,
}: {
	href: string;
	children: string;
	about?: string;
	quiet?: boolean;
}) {
	return (
		<Button asChild variant={quiet ? "ghost" : "outline"} className="h-11">
			<a href={href} aria-label={about ? `${children}: ${about}` : undefined}>
				{children}
			</a>
		</Button>
	);
}

/** Something only the person in front of the screen can be asked. It is not in the hub's own list. */
interface Prompt {
	id: string;
	title: string;
	href: string;
	label: string;
}

interface Row {
	key: string;
	severity: ReviewItem["severity"];
	title: string;
	detail?: string;
	from?: string;
	action: { href: string; label: string };
	item?: ReviewItem;
}

const details = { href: "#review", label: "Open review" };

/**
 * What needs you, in one line at the top of Overview. It opens in place into a short stack and can
 * be closed again, but it never leaves the page.
 */
export function ReviewStrip({
	review,
	sample,
	canManage,
	access,
	busy,
	notice,
	retrying,
	onRetry,
	onAcknowledge,
}: {
	review?: HubReview;
	sample: boolean;
	canManage: boolean;
	access: NavAccess;
	busy?: boolean;
	notice?: string;
	/** The failed load is being fetched again: the notice and the retry control stay where they are. */
	retrying?: boolean;
	/** Only while the last load failed. */
	onRetry?: () => void;
	onAcknowledge?: (item: ReviewItem) => void;
}) {
	const [open, setOpen] = useState(false);
	const [proxy] = useProxyState(canManage);
	const noticeTitle = useNoticeTitle(canManage);
	const title = useRef<HTMLHeadingElement>(null);
	const retryHadFocus = useRef(false);
	// The retry control leaves once the load succeeds. Note whether keyboard focus was on it then.
	const watchRetry = useCallback((node: HTMLButtonElement | null) => {
		if (!node) return;
		return () => {
			retryHadFocus.current = node.ownerDocument.activeElement === node;
		};
	}, []);
	useEffect(() => {
		if (retryHadFocus.current && review) title.current?.focus();
		retryHadFocus.current = false;
	});

	const problem = notice && (
		<div className="review-strip-notice">
			<output>{notice}</output>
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
		</div>
	);
	if (!review)
		return (
			<section
				className="review-strip"
				aria-label="What needs you"
				aria-busy={!notice || undefined}
			>
				{problem || <p className="hub-caption">Loading what needs you…</p>}
			</section>
		);

	const proxyTitle = proxyWaits(proxy);
	const prompts: Prompt[] = [
		...(proxyTitle
			? [{ id: "proxy", title: proxyTitle, href: "#review", label: "Answer" }]
			: []),
		...(noticeTitle
			? [
					{
						id: "knowledge",
						title: noticeTitle,
						href: "#knowledge",
						label: "Open Knowledge",
					},
				]
			: []),
	];
	const rows: Row[] = review.items
		.filter(({ response }) => response === "none")
		.map((item) => ({
			key: item.id,
			severity: item.severity,
			title: item.title,
			detail: friendlySource(item.detail),
			from: `Found by: ${item.foundBy}`,
			action: itemAction(item, access) ?? details,
			item,
		}));
	// Questions wait for an answer, so they stand before the notes.
	const notes = rows.findIndex(({ severity }) => severity === "info");
	rows.splice(
		notes < 0 ? rows.length : notes,
		0,
		...prompts.map(
			({ id, title, href, label }): Row => ({
				key: `prompt:${id}`,
				severity: "warning",
				title,
				action: { href, label },
			}),
		),
	);
	const count = review.waiting + prompts.length;
	const seen = review.open - review.waiting;
	// "Got it" quiets a reminder. A critical problem that is still there keeps its colour and name.
	const stillOpen = review.items.filter(
		({ severity, response }) => severity === "critical" && response !== "none",
	);
	const [serious] = stillOpen;
	const [first] = rows;
	const frame = (tone: string, children: ReactNode) => (
		<section
			className={`review-strip review-tone-${tone}`}
			aria-labelledby="review-strip-title"
		>
			{children}
			{problem}
		</section>
	);
	const example = sample && (
		<span className="routine-badge sample">Example data</span>
	);

	if (!first) {
		const clear = review.status === "clear" && !onRetry;
		const Icon = clear ? CircleCheck : CircleHelp;
		return frame(
			serious ? "critical" : clear ? "clear" : "unknown",
			<div className="review-strip-row">
				{serious ? (
					<SeverityIcon severity="critical" />
				) : (
					<span className="review-icon">
						<Icon aria-hidden />
					</span>
				)}
				<h2 id="review-strip-title" ref={title} tabIndex={-1}>
					<span className="sr-only">What needs you: </span>
					{clear
						? `All clear, checked ${relativeTime(review.checkedAt)}`
						: serious
							? `Still open: ${serious.title}${seen > 1 ? `, and ${seen - 1} more you have seen` : ""}`
							: seen
								? `Nothing new. ${seen} open ${seen === 1 ? "item" : "items"} you have seen`
								: onRetry
									? `This is from the last load. Last check: ${relativeTime(review.checkedAt)}`
									: review.headline}
				</h2>
				{example}
				<ActionLink quiet href="#review" about="Ancharr Review">
					{clear || seen ? "Review" : "See why"}
				</ActionLink>
			</div>,
		);
	}

	const more = count - 1;
	const inPlace = rows.slice(0, shownInPlace);
	return frame(
		serious ? "critical" : first.severity,
		<>
			<div className="review-strip-row">
				<SeverityIcon severity={first.severity} />
				<h2
					id="review-strip-title"
					ref={title}
					tabIndex={-1}
					title={first.title}
				>
					<span className="sr-only">What needs you: </span>
					{first.title}
				</h2>
				{example}
				<span className="review-strip-controls">
					{!open && (
						<ActionLink href={first.action.href} about={first.title}>
							{first.action.label}
						</ActionLink>
					)}
					<Button
						variant="ghost"
						className="h-11"
						aria-expanded={open}
						aria-controls="review-strip-list"
						onClick={() => setOpen(!open)}
					>
						{open ? "Close" : more ? `${more} more` : "Details"}
						<ChevronDown aria-hidden className={open ? "rotate-180" : ""} />
					</Button>
				</span>
			</div>
			{serious && (
				<div className="review-strip-row">
					<SeverityIcon severity="critical" />
					<p className="min-w-0 flex-1 text-sm wrap-anywhere">
						Still open: {serious.title}
						{stillOpen.length > 1 &&
							`, and ${stillOpen.length - 1} more critical you have seen`}
					</p>
					<ActionLink quiet href="#review" about={serious.title}>
						Review
					</ActionLink>
				</div>
			)}
			<div id="review-strip-list" hidden={!open}>
				{open && (
					<>
						<ul className="review-list">
							{inPlace.map(
								({ key, severity, title, detail, from, action, item }) => (
									<li key={key} className="review-row">
										<SeverityIcon severity={severity} />
										<div className="min-w-0 flex-1">
											<h3 className="finding-title">{title}</h3>
											{detail && <p className="hub-caption">{detail}</p>}
											{from && <p className="finding-source">{from}</p>}
											<div className="review-actions">
												<ActionLink href={action.href} about={title}>
													{action.label}
												</ActionLink>
												{item && canManage && onAcknowledge && (
													<AcknowledgeButton
														item={item}
														busy={busy}
														onAcknowledge={onAcknowledge}
													/>
												)}
											</div>
										</div>
									</li>
								),
							)}
						</ul>
						{review.notChecked.length > 0 && (
							<p className="hub-caption review-foot">
								{review.notChecked.length === 1
									? "1 thing was not checked."
									: `${review.notChecked.length} things were not checked.`}{" "}
								The review says which and why.
							</p>
						)}
						<div className="review-foot">
							<ActionLink quiet href="#review">
								{count > inPlace.length
									? `Open Ancharr Review, ${count - inPlace.length} more`
									: "Open Ancharr Review"}
							</ActionLink>
						</div>
					</>
				)}
			</div>
		</>,
	);
}

/** Says that a person has seen it. The problem itself stays open until a check finds it gone. */
export function AcknowledgeButton({
	item,
	busy,
	onAcknowledge,
}: {
	item: ReviewItem;
	busy?: boolean;
	onAcknowledge: (item: ReviewItem) => void;
}) {
	if (item.source !== "finding" || item.condition !== "open") return null;
	if (item.response !== "none") return null;
	return (
		<Button
			variant="ghost"
			className="h-11"
			aria-label={`Got it: ${item.title}`}
			aria-busy={busy || undefined}
			onClick={() => !busy && onAcknowledge(item)}
		>
			Got it
		</Button>
	);
}
