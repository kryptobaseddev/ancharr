/** Focuses a control when the one that had focus left the page; never takes focus from another. */
export function focusIfLost(target: HTMLElement | null): void {
	const page = target?.ownerDocument;
	if (page && (!page.activeElement || page.activeElement === page.body))
		target.focus();
}

/**
 * Where focus goes when a dialog closes: back to its opener while that is on the page and visible. A
 * hotkey also works over a menu or the navigation, which it closes, so then focus goes to the landmark.
 */
export function dialogFocusTarget(
	opener: HTMLElement | null | undefined,
	fallback: HTMLElement | null,
	openedWithHotkey = false,
): HTMLElement | null {
	if (!opener?.isConnected || opener.checkVisibility?.() === false)
		return fallback;
	return openedWithHotkey && opener.closest('[role="menu"], nav, aside')
		? fallback
		: opener;
}
