import { HotkeysProvider } from "@tanstack/react-hotkeys";
import type { QueryClient } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	HeadContent,
	Scripts,
} from "@tanstack/react-router";

import { PwaManager } from "../components/pwa-manager";
import { AncharrDevtools } from "../integrations/tanstack-devtools";
import { toSignInAddress } from "../lib/canonical-address";
import { hotkeysPlatform } from "../lib/hotkeys-platform";
import "../styles.css";

interface MyRouterContext {
	queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<MyRouterContext>()({
	beforeLoad: ({ location }) => toSignInAddress(location.href),
	loader: () => hotkeysPlatform(),
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{
				name: "viewport",
				content: "width=device-width, initial-scale=1, viewport-fit=cover",
			},
			{ name: "theme-color", content: "#0C0F12" },
			{ name: "color-scheme", content: "dark" },
			{ name: "apple-mobile-web-app-capable", content: "yes" },
			{
				name: "apple-mobile-web-app-status-bar-style",
				content: "black-translucent",
			},
			{ title: "Ancharr — Homelab & Media Command Hub" },
		],
		links: [
			{ rel: "manifest", href: "/manifest.webmanifest" },
			{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
			{ rel: "icon", href: "/favicon.ico", sizes: "any" },
			{ rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
		],
	}),
	shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
	const platform = Route.useLoaderData();
	return (
		<html lang="en" className="dark">
			<head>
				<HeadContent />
			</head>
			<body>
				<HotkeysProvider defaultOptions={{ platform }}>
					{children}
				</HotkeysProvider>
				<PwaManager />
				{/* Devtools expose cached private records, so they never ship in production. */}
				{import.meta.env.DEV && <AncharrDevtools />}
				<Scripts />
			</body>
		</html>
	);
}
