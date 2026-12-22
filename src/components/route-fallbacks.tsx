import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { Compass, RefreshCw, WifiOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, buttonVariants } from "./ui/button";

/**
 * Branded full-page fallback. Text is fixed: no error message, stack, URL, query or account
 * details are ever rendered, so nothing private reaches the screen, history or screenshots.
 */
function Fallback({
	icon,
	eyebrow,
	title,
	intro,
	children,
}: {
	icon: React.ReactNode;
	eyebrow: string;
	title: string;
	intro: string;
	children: React.ReactNode;
}) {
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	return (
		<main className="auth-shell">
			<div className="auth-brand">
				<img
					src="/brand/ancharr-logo-inverse.svg"
					alt="Ancharr"
					width="160"
					height="30"
				/>
			</div>
			<section className="auth-card" aria-labelledby="fallback-title">
				<div className="auth-icon" aria-hidden>
					{icon}
				</div>
				<p className="auth-eyebrow">{eyebrow}</p>
				<h1
					id="fallback-title"
					ref={heading}
					tabIndex={-1}
					className="rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
				>
					{title}
				</h1>
				<p className="auth-intro">{intro}</p>
				<div className="mt-5 grid gap-2">{children}</div>
			</section>
		</main>
	);
}

// A plain link, so the way out works even when the router itself is failing.
const home = (
	<a
		href="/"
		className={buttonVariants({ variant: "outline", className: "h-12 w-full" })}
	>
		Go to the dashboard
	</a>
);

/** Presentational error page; retry is injected so it renders without a router. */
export function RouteErrorView({
	offline,
	onRetry,
	retrying = false,
}: {
	offline: boolean;
	onRetry: () => void;
	retrying?: boolean;
}) {
	return (
		<Fallback
			icon={offline ? <WifiOff /> : <RefreshCw />}
			eyebrow={offline ? "Offline" : "Page error"}
			title={offline ? "You are offline" : "This page could not load"}
			intro={
				offline
					? "Reconnect to your home network, then reload this page."
					: "Ancharr could not load this page. Reload it, or go back to the dashboard."
			}
		>
			<Button
				type="button"
				className="h-12 w-full"
				aria-busy={retrying}
				onClick={() => {
					if (!retrying) onRetry();
				}}
			>
				{retrying ? "Reloading…" : "Reload this page"}
			</Button>
			{home}
		</Fallback>
	);
}

/**
 * Router default error component: re-runs loaders, then resets the boundary. A retry that
 * fails again lands back on this page with both recovery paths, never a blank screen.
 */
export function RouteError({ reset }: ErrorComponentProps) {
	const router = useRouter();
	const [retrying, setRetrying] = useState(false);
	const offline =
		typeof navigator !== "undefined" && navigator.onLine === false;
	return (
		<RouteErrorView
			offline={offline}
			retrying={retrying}
			onRetry={() => {
				setRetrying(true);
				void router
					.invalidate()
					.catch(() => undefined)
					.finally(() => {
						setRetrying(false);
						reset();
					});
			}}
		/>
	);
}

/** Router default not-found page. */
export function RouteNotFound() {
	return (
		<Fallback
			icon={<Compass />}
			eyebrow="Not found"
			title="This page does not exist"
			intro="The link may be old or mistyped. Your dashboard is one tap away."
		>
			{home}
		</Fallback>
	);
}
