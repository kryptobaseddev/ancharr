import {
	type RefObject,
	useLayoutEffect,
	useState,
	useSyncExternalStore,
} from "react";

const canMatch = () =>
	typeof window !== "undefined" && typeof window.matchMedia === "function";

/** Whether a CSS media query matches now. False on the server and where the browser cannot say. */
export function useMediaQuery(query: string): boolean {
	return useSyncExternalStore(
		(changed) => {
			if (!canMatch()) return () => undefined;
			const media = window.matchMedia(query);
			media.addEventListener("change", changed);
			return () => media.removeEventListener("change", changed);
		},
		() => canMatch() && window.matchMedia(query).matches,
		() => false,
	);
}

/** Whether an element is narrower than this many pixels, whatever the width of the screen. */
export function useNarrowerThan(
	ref: RefObject<Element | null>,
	width: number,
): boolean {
	const [narrow, setNarrow] = useState(false);
	useLayoutEffect(() => {
		const node = ref.current;
		if (!node || typeof ResizeObserver === "undefined") return;
		const measure = () => setNarrow(node.getBoundingClientRect().width < width);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [ref, width]);
	return narrow;
}
