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
	organizationClient,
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
import { organizationAc, organizationRoles } from "#/lib/organization-access";
import {
	clearExpectedOrganization,
	initializeExpectedOrganization,
	setExpectedOrganization,
	setExpectedOrganizationHeader,
} from "#/lib/owner-request";
import { endReauth, noteSession } from "#/lib/session-reauth";

const ACCOUNT_CHANGING_AUTH_PATHS = [
	"/sign-out",
	"/multi-session/set-active",
	"/multi-session/revoke",
	"/admin/impersonate-user",
	"/admin/stop-impersonating",
	"/delete-user",
];

const SNAPSHOT_CLEARING_AUTH_PATHS = [
	...ACCOUNT_CHANGING_AUTH_PATHS,
	// These can open another organization, whose records are not in the copy.
	"/organization/set-active",
	"/organization/create",
	"/organization/accept-invitation",
	"/organization/leave",
	"/organization/delete",
];

function isSnapshotClearingAuthUrl(url: string | URL): boolean {
	const value = typeof url === "string" ? url : url.toString();
	return SNAPSHOT_CLEARING_AUTH_PATHS.some((path) => value.includes(path));
}

function isAccountChangingAuthUrl(url: string | URL): boolean {
	const value = typeof url === "string" ? url : url.toString();
	return ACCOUNT_CHANGING_AUTH_PATHS.some((path) => value.includes(path));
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
		organizationClient({
			ac: organizationAc,
			roles: organizationRoles,
			teams: { enabled: true },
			dynamicAccessControl: { enabled: true },
		}),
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
				setExpectedOrganizationHeader(context.headers);
			}
			const headers = await captchaRequestHeaders(context.url);
			for (const [name, value] of Object.entries(headers))
				context.headers.set(name, value);
		},
		onResponse: async (context) => {
			const session = sentFor.get(context.request);
			const url = context.request.url.toString();
			if (context.response.ok && isAccountChangingAuthUrl(url)) {
				endReauth();
				clearExpectedOrganization();
			}
			const opening = [
				"/organization/set-active",
				"/organization/create",
				"/organization/accept-invitation",
			].find((path) => url.includes(path));
			if (context.response.ok && opening) {
				const result = (await context.response
					.clone()
					.json()
					.catch(() => undefined)) as
					| {
							id?: unknown;
							member?: { organizationId?: unknown };
					  }
					| null
					| undefined;
				if (result === null && opening === "/organization/set-active")
					clearExpectedOrganization();
				else {
					const id =
						opening === "/organization/accept-invitation"
							? result?.member?.organizationId
							: result?.id;
					if (typeof id === "string") setExpectedOrganization(id);
				}
			}
			if (context.response.ok && url.includes("/get-session")) {
				const data = (await context.response
					.clone()
					.json()
					.catch(() => undefined)) as
					| {
							user?: { id?: string };
							access?: {
								organization?: { id?: unknown } | null;
							} | null;
					  }
					| null
					| undefined;
				if (data !== undefined) noteSession(data?.user?.id ?? null);
				if (data !== null)
					initializeExpectedOrganization(data?.access?.organization?.id);
			}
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
