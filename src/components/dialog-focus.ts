export function dialogFocusTarget(
	opener: HTMLElement | null | undefined,
	fallback: HTMLElement | null,
): HTMLElement | null {
	return opener?.isConnected ? opener : fallback;
}
