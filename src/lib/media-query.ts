import { useSyncExternalStore } from "react";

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
