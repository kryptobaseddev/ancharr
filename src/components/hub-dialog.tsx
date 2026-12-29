import { cn } from "cn";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { Children, type ComponentProps, isValidElement, type Ref } from "react";
import { Button } from "./ui/button";

/** Moves focus to the heading of a new step, with the dialog's title and progress in view above it. */
export function focusStep(heading: HTMLElement | null) {
	const scroller = heading?.closest?.(".hub-dialog-scroll");
	if (scroller) scroller.scrollTop = 0;
	heading?.focus({ preventScroll: !!scroller });
}

/**
 * Dialog frame that scrolls its content under a title and a Close button that stay in place.
 * The title has to be a direct child. Close stays last in the tab order.
 */
export function HubDialogContent({
	className,
	scrollRef,
	closeRef,
	children,
	...props
}: ComponentProps<typeof Dialog.Content> & {
	scrollRef?: Ref<HTMLDivElement>;
	closeRef?: Ref<HTMLButtonElement>;
}) {
	const parts = Children.toArray(children);
	const isTitle = (part: (typeof parts)[number]) =>
		isValidElement(part) && part.type === Dialog.Title;
	return (
		<Dialog.Content
			{...props}
			className={cn("hub-dialog framed flex-col", className)}
		>
			<div className="shrink-0 px-6 pt-6 pb-2 max-[380px]:px-4.5 max-[380px]:pt-4.5">
				{parts.filter(isTitle)}
			</div>
			<div ref={scrollRef} className="hub-dialog-scroll pt-0">
				{parts.filter((part) => !isTitle(part))}
			</div>
			<Dialog.Close asChild>
				<Button
					ref={closeRef}
					aria-label="Close"
					variant="ghost"
					size="icon"
					className="absolute top-3 right-3 z-20 size-11 bg-card"
					onKeyDown={(event) => {
						// Tab goes round to the first control, and the focus trap does not scroll to it.
						if (event.key === "Tab" && !event.shiftKey)
							event.currentTarget.parentElement
								?.querySelector(".hub-dialog-scroll")
								?.scrollTo(0, 0);
					}}
				>
					<X aria-hidden />
				</Button>
			</Dialog.Close>
		</Dialog.Content>
	);
}
