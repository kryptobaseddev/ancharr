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
		customSessionClient<typeof auth>(),
	],
	fetchOptions: {
		credentials: "same-origin",
		cache: "no-store",
		onRequest: async (context) => {
			const headers = await captchaRequestHeaders(context.url);
			for (const [name, value] of Object.entries(headers))
				context.headers.set(name, value);
		},
		onResponse: (context) => {
			captchaRequestFinished(context.request.url);
		},
	},
});

export type AuthSession = typeof authClient.$Infer.Session;
