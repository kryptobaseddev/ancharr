import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
	type KeyboardEvent,
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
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

/**
 * The one home of an open conversation. It stays mounted while the owner moves between pages, so
 * a running reply, a draft and a proposal under review survive; only Close ends it.
 */
export function InlineAskPanel({
	askId,
	context,
	fullPage = false,
	onClose,
	children,
}: {
	/** Changes with every question, so a new one reopens a collapsed panel. */
	askId: number;
	/** Absent once the owner clears the page context. */
	context?: AssistantContext;
	/** On the Hub AI page the conversation is the page: no panel heading and no collapse. */
	fullPage?: boolean;
	onClose: () => void;
	children: ReactNode;
}): ReactElement {
	const [expanded, setExpanded] = useState(true);
	const heading = useRef<HTMLHeadingElement>(null);
	const toggle = useRef<HTMLButtonElement>(null);
	const contentId = useId();
	const headingId = useId();
	const open = fullPage || expanded;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each new question reopens the panel and moves focus to it
	useEffect(() => {
		setExpanded(true);
		heading.current?.focus();
	}, [askId]);

	function onKeyDown(event: KeyboardEvent<HTMLElement>) {
		const panel = event.currentTarget;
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
		setExpanded(false);
		toggle.current?.focus();
	}

	return (
		<section
			className={fullPage ? "mb-4 space-y-4" : "hub-card mb-4 space-y-4"}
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
							ref={toggle}
							type="button"
							variant="outline"
							className="min-h-11"
							aria-expanded={expanded}
							aria-controls={contentId}
							onClick={() => setExpanded((current) => !current)}
						>
							{expanded ? (
								<ChevronUp aria-hidden />
							) : (
								<ChevronDown aria-hidden />
							)}
							{expanded ? "Collapse" : "Expand"}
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
			<div id={contentId} hidden={!open}>
				{children}
			</div>
		</section>
	);
}
