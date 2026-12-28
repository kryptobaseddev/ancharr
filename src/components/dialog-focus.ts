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
