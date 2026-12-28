import { cn } from "cn";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import type { ComponentProps, Ref } from "react";
import { Button } from "./ui/button";

/** Moves focus to the heading of a new step, with the dialog's title and progress in view above it. */
export function focusStep(heading: HTMLElement | null) {
	const scroller = heading?.closest?.(".hub-dialog-scroll");
	if (scroller) scroller.scrollTop = 0;
	heading?.focus({ preventScroll: !!scroller });
}

/** Dialog frame that scrolls its content under a Close button that stays in place. Close stays last in the tab order. */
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
	return (
		<Dialog.Content {...props} className={cn("hub-dialog framed", className)}>
			<div ref={scrollRef} className="hub-dialog-scroll">
				{children}
			</div>
			<Dialog.Close asChild>
				<Button
					ref={closeRef}
					aria-label="Close"
					variant="ghost"
					size="icon"
					className="absolute top-3 right-3 z-20 size-11 bg-card"
				>
					<X aria-hidden />
				</Button>
			</Dialog.Close>
		</Dialog.Content>
	);
}
