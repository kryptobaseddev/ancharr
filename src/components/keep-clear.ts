/**
 * Scrolls a control that keyboard focus reached into view, clear of the tab bar, Ask button or
 * sample question. The caller says so when it knows of a key that the browser does not count.
 */
export function keepClear(target: Element, keyboard = false): void {
	if (!keyboard && !target.matches(":focus-visible")) return;
	// The Ask button itself, its workspace and dialogs float too; the page behind them stays.
	if (
		target.closest(".ask-launcher, .ask-composer, .ask-drawer, [role=dialog]")
	)
		return;
	// The browser scrolls to the control first, with no idea of what floats above it.
	requestAnimationFrame(() => {
		if (document.activeElement !== target) return;
		// A radio or checkbox inside its label is seen and tapped as the whole row.
		const shown = target.closest("label") ?? target;
		const covers = [
			...document.querySelectorAll(".hub-tabs, .ask-launcher, .ask-composer"),
		];
		// Cut off at the top edge: bring it down, unless it would not fit above what floats there.
		const top = shown.getBoundingClientRect();
		const floor = covers
			.map((cover) => cover.getBoundingClientRect())
			.filter(
				(over) =>
					over.height &&
					over.top > 0 &&
					top.right > over.left &&
					top.left < over.right,
			)
			.reduce((least, over) => Math.min(least, over.top), window.innerHeight);
		if (top.top < 0 && top.height < floor) {
			window.scrollBy({
				top: top.top - Math.min(12, floor - top.height),
				behavior: "instant",
			});
			return;
		}
		// The lowest first: clear of the tab bar, the control can end up behind the Ask button above it.
		const edge = (cover: Element) => cover.getBoundingClientRect().top;
		for (const cover of covers.sort((a, b) => edge(b) - edge(a))) {
			const box = shown.getBoundingClientRect();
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
