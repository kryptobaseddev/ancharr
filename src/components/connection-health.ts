import type { Driver, Provider } from "#/lib/adapters/providers";

export type ConnectionState = "unchecked" | "ok" | "stale" | "failed";

export interface ConnectionHealth {
	state: ConnectionState;
	label: string;
	/** Verb for the manual check button. */
	action: "Check" | "Refresh" | "Retry";
	checkedAt?: string;
	lastOkAt?: string;
	/** What the owner can do next; never a guess about their network. */
	hint?: string;
}

const day = 24 * 60 * 60_000;
/** Allowed difference between the hub's clock and this browser's. */
export const clockSkewMs = 5 * 60_000;

/** A reading counts as stale after two missed automatic intervals, or a day without a schedule. */
export function staleAfterMs(provider: Pick<Provider, "schedule">): number {
	return provider.schedule
		? provider.schedule.intervalMinutes * 2 * 60_000
		: day;
}

/** Health from the saved reading only. Nothing here contacts a provider. */
export function connectionHealth(
	provider: Pick<Provider, "reading" | "lastOkAt" | "schedule">,
	now = Date.now(),
): ConnectionHealth {
	const { reading, lastOkAt } = provider;
	if (!reading)
		return {
			state: "unchecked",
			label: "Not checked yet",
			action: "Check",
			hint: provider.schedule
				? "Ancharr checks this by itself."
				: "Select Check to read this connection once. Nothing is contacted until you do.",
		};
	if (!reading.ok)
		return {
			state: "failed",
			label: "Last check failed",
			action: "Retry",
			checkedAt: reading.checkedAt,
			lastOkAt,
			hint: lastOkAt
				? "This check replaced the earlier readings, so none are shown for this connection. Fix the cause below, then select Retry."
				: "This connection has never worked. Check the address and credentials, then select Retry.",
		};
	const age = now - Date.parse(reading.checkedAt);
	if (age < -clockSkewMs)
		return {
			state: "stale",
			label: "Check time is unclear",
			action: "Refresh",
			checkedAt: reading.checkedAt,
			lastOkAt,
			hint: "The saved check time is ahead of this device's clock. Check the hub's time setting, then select Refresh.",
		};
	if (!(age <= staleAfterMs(provider)))
		return {
			state: "stale",
			label: "Reading is out of date",
			action: "Refresh",
			checkedAt: reading.checkedAt,
			lastOkAt,
			hint: provider.schedule
				? "Automatic checks have not landed recently. Select Refresh, or review the schedule."
				: "Select Refresh for a current reading, or turn on automatic checks.",
		};
	return {
		state: "ok",
		label: "Working",
		action: "Refresh",
		checkedAt: reading.checkedAt,
		lastOkAt,
	};
}

/**
 * Pairing preflight for drivers whose requirements Ancharr's own readers
 * define. Each line restates what the reader sends or refuses.
 */
export const pairingPreflight: Partial<Record<Driver, string[]>> = {
	technitium: [
		"Create an API token for a user that can view zones. Ancharr reads the zone list only, with Authorization: Bearer.",
		"Bearer tokens need a Technitium DNS Server release that accepts them. If the check is refused, update Technitium or create a new token.",
		"Use the private address and port of the Technitium web console.",
	],
	npm: [
		"Sign in with the email and password of a separate NGINX Proxy Manager user for Ancharr. Ancharr cannot complete a two-factor sign-in, so keep two-factor on your own accounts rather than turning it off.",
		"Ancharr signs in once per check and reads proxy hosts only. Changes happen only through a separate reviewed approval.",
		"Use the private address and admin port of NGINX Proxy Manager, not a proxied site.",
	],
	adguard: [
		"Enter the username and password of your AdGuard Home web console. Ancharr reads status, DNS rewrites and DHCP leases with HTTP GET and Basic Auth only.",
		"Use the private address and port of the AdGuard Home web console (for example port 3000 or 80). Prefer HTTPS on your LAN so Basic Auth credentials are not sent in cleartext.",
	],
	traefik: [
		"Enable the read-only Traefik API on a private address and port only; never expose api@internal to the internet.",
		"If your Traefik API sits behind Basic Auth middleware, add it manually here and enter its username and password (prefer HTTPS on your LAN). Automatic discovery only detects an unauthenticated private API; leave both fields blank when no Basic Auth is configured.",
		"Ancharr reads HTTP routers and services with GET only and never modifies routes.",
	],
	unifi: [
		"In UniFi Network, open Integrations and create an API key. The key can do what the account that makes it can do, so use a view-only account if yours can make one.",
		"Ancharr reads sites, connected devices and UniFi equipment with GET only.",
		"Use the private https address of your UniFi console.",
	],
	opnsense: [
		'In OPNsense, open System, Access, Users. Add a user for Ancharr with only the privilege "Diagnostics: ARP Table" and create an API key for that user. The file you get holds the key and the secret.',
		"Ancharr reads the list of devices with GET only. OPNsense may look up their names in your DNS.",
		"Use the private https address of OPNsense.",
	],
	beszel: [
		"Create a dedicated read-only user (role: readonly) in Beszel and share only the monitored systems you want Ancharr to read.",
		"Ancharr signs in once per check as that user and reads system metrics with GET only.",
		"Use the private address and port of your Beszel hub (default port 8090). Prefer HTTPS on your LAN so your sign-in password is not sent in cleartext.",
	],
};

/** What the two sign-in fields are called, for the types that need both. */
export const signInLabels: Partial<
	Record<Driver, readonly [identity: string, secret: string]>
> = {
	npm: ["Email", "Password"],
	beszel: ["Email", "Password"],
	nzbget: ["Username", "Password"],
	adguard: ["Username", "Password"],
	traefik: ["Username", "Password"],
	opnsense: ["API key", "API secret"],
};

export type SignInAccess = "secure" | "local-http" | "other" | "http";

/** Whether an origin is a plain HTTP loopback address on this device. */
export function isLoopbackHttpOrigin(origin: string): boolean {
	try {
		const url = new URL(origin);
		return (
			url.protocol === "http:" &&
			["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
		);
	} catch {
		return false;
	}
}

/** Compare the page the owner is on with the configured sign-in origin. */
export function signInAccess(
	configured: string,
	current: string,
): SignInAccess {
	if (current === configured)
		return configured.startsWith("https://") ? "secure" : "local-http";
	// Only a secure sign-in address can have an HTTP shortcut that forwards to it.
	return configured.startsWith("https://") && current.startsWith("http://")
		? "http"
		: "other";
}
