import {
	TanStackDevtools,
	type TanStackDevtoolsReactInit,
} from "@tanstack/react-devtools";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { useEffect, useState } from "react";
import TanStackQueryDevtools from "./tanstack-query/devtools";

/** Matches the `src/styles.css` breakpoint where `.hub-tabs` hides and `.hub-rail` takes over. */
export const DEVTOOLS_VIEWPORT_QUERY = "(min-width: 768px)";

export const DEVTOOLS_CONFIG: NonNullable<TanStackDevtoolsReactInit["config"]> =
	{
		position: "bottom-right",
	};

export function AncharrDevtools() {
	const [enabled, setEnabled] = useState(false);

	useEffect(() => {
		if (
			typeof window === "undefined" ||
			typeof window.matchMedia !== "function"
		) {
			return;
		}
		const query = window.matchMedia(DEVTOOLS_VIEWPORT_QUERY);
		const sync = () => setEnabled(query.matches);
		sync();
		query.addEventListener("change", sync);
		return () => query.removeEventListener("change", sync);
	}, []);

	if (!enabled) return null;

	return (
		<TanStackDevtools
			config={DEVTOOLS_CONFIG}
			plugins={[
				{
					name: "TanStack Router",
					render: <TanStackRouterDevtoolsPanel />,
				},
				TanStackQueryDevtools,
			]}
		/>
	);
}
