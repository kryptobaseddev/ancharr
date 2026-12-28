import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { passkeyClient } from "@better-auth/passkey/client";
import {
	adminClient,
	anonymousClient,
	customSessionClient,
	emailOTPClient,
	jwtClient,
	lastLoginMethodClient,
	magicLinkClient,
	multiSessionClient,
	oneTimeTokenClient,
	phoneNumberClient,
	twoFactorClient,
	usernameClient,
} from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import type { auth } from "#/lib/better-auth.server";
import {
	captchaRequestFinished,
	captchaRequestHeaders,
} from "#/lib/captcha-client";
import {
	beginSessionRequest,
	clearPrivateOfflineSnapshot,
	isSessionRequestCurrent,
	markPrivateOfflineSignOut,
	type SessionToken,
} from "#/lib/offline-snapshot";
import { assertOnlineForWrite } from "#/lib/offline-status";

const SNAPSHOT_CLEARING_AUTH_PATHS = [
	"/sign-out",
	"/multi-session/set-active",
	"/multi-session/revoke",
	"/admin/impersonate-user",
	"/admin/stop-impersonating",
	"/delete-user",
];

function isSnapshotClearingAuthUrl(url: string | URL): boolean {
	const value = typeof url === "string" ? url : url.toString();
	return SNAPSHOT_CLEARING_AUTH_PATHS.some((path) => value.includes(path));
}

/** Who each request was sent for; its answer carries the same request object. */
const sentFor = new WeakMap<object, SessionToken>();

export const authClient = createAuthClient({
	plugins: [
		adminClient(),
		anonymousClient(),
		emailOTPClient(),
		jwtClient(),
		magicLinkClient(),
		oneTimeTokenClient(),
		phoneNumberClient(),
		twoFactorClient(),
		usernameClient(),
		passkeyClient(),
		multiSessionClient(),
		lastLoginMethodClient(),
		// Sends the signed request on the page with each sign-in step, which resumes it.
		oauthProviderClient(),
		customSessionClient<typeof auth>(),
	],
	fetchOptions: {
		credentials: "same-origin",
		cache: "no-store",
		onRequest: async (context) => {
			const method = String(context.method ?? "GET").toUpperCase();
			if (isSnapshotClearingAuthUrl(context.url)) markPrivateOfflineSignOut();
			sentFor.set(context, beginSessionRequest());
			if (method !== "GET" && method !== "HEAD") {
				assertOnlineForWrite();
			}
			const headers = await captchaRequestHeaders(context.url);
			for (const [name, value] of Object.entries(headers))
				context.headers.set(name, value);
		},
		onResponse: (context) => {
			const session = sentFor.get(context.request);
			// Again once it is done: another tab may have read while the hub still said yes.
			if (isSnapshotClearingAuthUrl(context.request.url))
				markPrivateOfflineSignOut();
			// A wrong password says nothing about who is signed in.
			else if (
				context.response.status === 401 &&
				!context.request.url.toString().includes("/sign-in/") &&
				// Late, for a session that ended: it says nothing about who is signed in now.
				(!session || isSessionRequestCurrent(session))
			)
				clearPrivateOfflineSnapshot({ keepOwner: true });
			captchaRequestFinished(context.request.url);
		},
	},
});

export type AuthSession = typeof authClient.$Infer.Session;
