/** Scrolls a control that keyboard focus reached out from behind the tab bar and the Ask button. */
export function keepClear(target: Element): void {
	if (!target.matches(":focus-visible")) return;
	// The Ask button itself, its workspace and dialogs float too; the page behind them stays.
	if (target.closest(".ask-launcher, .ask-drawer, [role=dialog]")) return;
	// The browser scrolls to the control first, with no idea of what floats above it.
	requestAnimationFrame(() => {
		if (document.activeElement !== target) return;
		for (const cover of document.querySelectorAll(".hub-tabs, .ask-launcher")) {
			const box = target.getBoundingClientRect();
			const over = cover.getBoundingClientRect();
			if (
				over.height &&
				box.height < over.top &&
				box.bottom > over.top &&
				box.top < over.bottom &&
				box.right > over.left &&
				box.left < over.right
			)
				window.scrollBy({
					top: box.bottom - over.top + 12,
					behavior: "instant",
				});
		}
	});
}
