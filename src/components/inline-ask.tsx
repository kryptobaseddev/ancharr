import { PanelRightClose, X } from "lucide-react";
import {
	type KeyboardEvent,
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useRef,
} from "react";
import type { AssistantContext } from "./hub-assistant";
import { Button } from "./ui/button";

/**
 * Whether Escape should collapse the panel. A menu or dialog opened from it renders outside its
 * DOM or has already handled the key, and Escape during text composition belongs to the keyboard.
 */
export function escapeCollapses(event: {
	key: string;
	defaultPrevented: boolean;
	composing: boolean;
	inside: boolean;
	popupOpen: boolean;
}): boolean {
	return (
		event.key === "Escape" &&
		event.inside &&
		!event.defaultPrevented &&
		!event.composing &&
		!event.popupOpen
	);
}

const tabStops = (panel: HTMLElement) =>
	[
		...panel.querySelectorAll<HTMLElement>(
			'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
		),
	].filter((stop) => stop.checkVisibility());

/**
 * The one home of an open conversation: a workspace beside the page, or over it below 1280 px. It
 * stays mounted while the owner moves between pages or collapses it, so a running reply, a draft
 * and a proposal under review survive; only Close ends it.
 */
export function InlineAskPanel({
	askId,
	context,
	fullPage = false,
	expanded = true,
	modal = false,
	onExpandedChange,
	onClose,
	children,
}: {
	/** Changes with every question, so a new one reopens a collapsed panel. */
	askId: number;
	/** Absent once the owner clears the page context. */
	context?: AssistantContext;
	/** On the Hub AI page the conversation is the page: no panel heading and no collapse. */
	fullPage?: boolean;
	/** Collapsed, the workspace is hidden and the Ask button leads back to it. */
	expanded?: boolean;
	/** It lies over the page, as on a phone or tablet: the page is out of reach until it collapses. */
	modal?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	onClose: () => void;
	children: ReactNode;
}): ReactElement {
	const section = useRef<HTMLElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const contentId = useId();
	const headingId = useId();
	const open = fullPage || expanded;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each new question, and each return to a collapsed workspace, moves focus to it
	useEffect(() => {
		if (open) heading.current?.focus();
	}, [askId, open]);

	const covers = modal && !fullPage;
	// Safari's Tab passes over buttons, so it can leave without ever reaching the last control.
	useEffect(() => {
		const panel = section.current;
		const page = panel?.ownerDocument;
		if (fullPage || !expanded || !page) return;
		// The control in use here. A dialog or menu over the hub leaves it as it was.
		let used: Element | null = null;
		const keepInside = ({ target }: FocusEvent) => {
			if (!(target instanceof Element)) return;
			if (panel.contains(target)) used = target;
			// Dialogs and menus stand outside the hub's own page.
			else if (target.closest(".anchor-hub")) {
				used = null;
				if (covers) tabStops(panel)[0]?.focus();
			}
		};
		// A control that is hidden, removed or disabled while in use drops the focus on the body, where
		// neither Tab nor Escape reaches the panel. A control that takes the focus itself goes first.
		let frame = 0;
		const check = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				const at = page.activeElement;
				if (!used || (at && at !== page.body && at !== used)) return;
				if (!used.checkVisibility() || used.matches(":disabled"))
					heading.current?.focus();
				// A click on plain text of the page beside it: the owner moved on.
				else if (at !== used && !covers) used = null;
			});
		};
		const changes = new MutationObserver(check);
		changes.observe(panel, {
			attributeFilter: ["disabled", "hidden"],
			childList: true,
			subtree: true,
		});
		// The window became too narrow for both while the page had the focus, or lost it over this.
		const at = page.activeElement;
		if (
			covers &&
			at instanceof Element &&
			!panel.contains(at) &&
			(at === page.body || at.closest(".anchor-hub"))
		)
			heading.current?.focus();
		if (panel.contains(page.activeElement)) used = page.activeElement;
		page.addEventListener("focusin", keepInside);
		page.addEventListener("focusout", check);
		return () => {
			cancelAnimationFrame(frame);
			changes.disconnect();
			page.removeEventListener("focusin", keepInside);
			page.removeEventListener("focusout", check);
		};
	}, [covers, fullPage, expanded]);
	function onKeyDown(event: KeyboardEvent<HTMLElement>) {
		const panel = event.currentTarget;
		if (covers && expanded && event.key === "Tab") {
			// A dialog opened from here keeps its own Tab order.
			if (!(event.target instanceof Node && panel.contains(event.target)))
				return;
			const stops = tabStops(panel);
			const [first] = stops;
			const last = stops.at(-1);
			const at = document.activeElement;
			// The heading takes focus on opening, and the panel on a click on plain text; neither is a stop.
			if (
				at === panel ||
				(event.shiftKey ? at === first || at === heading.current : at === last)
			) {
				event.preventDefault();
				(event.shiftKey ? last : first)?.focus();
			}
			return;
		}
		if (
			fullPage ||
			!expanded ||
			!escapeCollapses({
				key: event.key,
				defaultPrevented: event.defaultPrevented,
				composing: event.nativeEvent.isComposing,
				inside: event.target instanceof Node && panel.contains(event.target),
				popupOpen: Boolean(
					panel.querySelector('[aria-haspopup][aria-expanded="true"]'),
				),
			})
		)
			return;
		// Some inputs clear themselves on Escape; collapsing must keep what was typed.
		event.preventDefault();
		onExpandedChange?.(false);
	}

	const panel = (
		// biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal is set only together with the dialog role
		<section
			ref={section}
			// One element for both, so a conversation survives the move to the Hub AI page and back.
			className={fullPage ? "mb-4 space-y-4" : "ask-drawer"}
			hidden={!open}
			role={covers ? "dialog" : undefined}
			aria-modal={covers || undefined}
			tabIndex={covers ? -1 : undefined}
			aria-label={fullPage ? "Conversation" : undefined}
			aria-labelledby={fullPage ? undefined : headingId}
			onKeyDown={onKeyDown}
		>
			<header className="flex flex-wrap items-center justify-between gap-3">
				{!fullPage && (
					<div className="min-w-0">
						<h2
							id={headingId}
							ref={heading}
							tabIndex={-1}
							className="hub-heading wrap-anywhere"
						>
							{context ? `Ask about ${context.scopeLabel}` : "Ask Hub AI"}
						</h2>
						<p className="hub-caption">
							Review every proposed action before approving it.
						</p>
					</div>
				)}
				<div className="ml-auto flex gap-2">
					{!fullPage && (
						<Button
							type="button"
							variant="outline"
							className="min-h-11"
							aria-expanded={expanded}
							aria-controls={contentId}
							onClick={() => onExpandedChange?.(false)}
						>
							<PanelRightClose aria-hidden />
							Collapse
						</Button>
					)}
					<Button
						type="button"
						variant="ghost"
						className="min-h-11"
						aria-label="Close Ask and end this conversation"
						onClick={onClose}
					>
						<X aria-hidden />
						Close
					</Button>
				</div>
			</header>
			<div id={contentId}>{children}</div>
		</section>
	);
	return (
		<>
			{covers && expanded && (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: a shortcut for the pointer; Escape and Collapse do the same
				<div className="ask-cover" onClick={() => onExpandedChange?.(false)} />
			)}
			{panel}
		</>
	);
}
