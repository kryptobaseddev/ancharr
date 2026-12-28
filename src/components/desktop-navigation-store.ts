import { useCreateStore, useSelector } from "@tanstack/react-store";
import { useLayoutEffect } from "react";

const STORAGE_KEY = "ancharr.desktopNavCollapsed";

function readDesktopNavCollapsed(): boolean {
	try {
		return (
			typeof window !== "undefined" &&
			window.localStorage.getItem(STORAGE_KEY) === "true"
		);
	} catch {
		return false;
	}
}

export function useDesktopNavigation() {
	const store = useCreateStore({ collapsed: false });
	const collapsed = useSelector(store, (state) => state.collapsed);

	useLayoutEffect(() => {
		// Restored before the first paint, so a collapsed menu never shows wide and snaps shut.
		store.setState(() => ({ collapsed: readDesktopNavCollapsed() }));
	}, [store]);

	return {
		collapsed,
		toggle: () => {
			store.setState((state) => {
				const next = !state.collapsed;
				try {
					window.localStorage.setItem(STORAGE_KEY, next ? "true" : "false");
				} catch {
					// The preference still works for this page when persistence is unavailable.
				}
				return { collapsed: next };
			});
		},
	};
}
