import { redirect } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";

const loopback = ["127.0.0.1", "[::1]"];

/**
 * Where a page asked for on a loopback address belongs when the hub signs people in on
 * `localhost`. Sign-in accepts one address only, so 127.0.0.1 would let nobody in.
 */
export function localhostAddress(
	configured: string | undefined,
	host: string | undefined,
	path: string,
): string | undefined {
	if (!host || !path.startsWith("/")) return undefined;
	// Sign-in reads this setting the same way: unset means localhost, and loopback becomes localhost.
	const home = URL.parse(
		configured?.trim() || `http://localhost:${process.env.PORT || 3077}`,
	);
	if (home && loopback.includes(home.hostname)) home.hostname = "localhost";
	const asked = URL.parse(`http://${host}`);
	if (
		home?.protocol !== "http:" ||
		home.hostname !== "localhost" ||
		!asked ||
		!loopback.includes(asked.hostname) ||
		asked.port !== home.port
	)
		return undefined;
	return home.origin + path;
}

/** Send a browser from 127.0.0.1 to localhost before the page renders. */
export const toSignInAddress = createIsomorphicFn()
	.server((path: string): void => {
		// Behind a proxy the address here is not the one in the browser.
		if (
			["x-forwarded-for", "x-forwarded-host", "forwarded"].some((name) =>
				getRequestHeader(name),
			)
		)
			return;
		const href = localhostAddress(
			process.env.BETTER_AUTH_URL,
			getRequestHeader("host"),
			path,
		);
		if (href) throw redirect({ href, statusCode: 307 });
	})
	.client((_path: string): void => undefined);
