import { useEffect, useState } from "react";
import { type AuthCaptchaConfig, parseCaptchaConfig } from "#/lib/auth-captcha";
import { configureCaptcha } from "#/lib/captcha-client";

export type PublicOAuthProviderMethod = {
	id: string;
	name: string;
	kind: string;
};

export type AuthMethods = {
	username: boolean;
	anonymous: boolean;
	emailRecovery: boolean;
	magicLink: boolean;
	emailOtp: boolean;
	phone: boolean;
	jwt: boolean;
	bearer: boolean;
	oneTimeToken: boolean;
	multiSession: boolean;
	impersonation: boolean;
	oauthProxy: boolean;
	oauthProvider: boolean;
	oneTapClientId: string | null;
	oauthProviders: PublicOAuthProviderMethod[];
	captcha: AuthCaptchaConfig | null;
};

const disabled: AuthMethods = {
	username: false,
	anonymous: false,
	emailRecovery: false,
	magicLink: false,
	emailOtp: false,
	phone: false,
	jwt: false,
	bearer: false,
	oneTimeToken: false,
	multiSession: false,
	impersonation: false,
	oauthProxy: false,
	oauthProvider: false,
	oneTapClientId: null,
	oauthProviders: [],
	captcha: null,
};

function parseOAuthProviders(raw: unknown): PublicOAuthProviderMethod[] {
	if (!Array.isArray(raw)) return [];
	const result: PublicOAuthProviderMethod[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const id = "id" in entry && typeof entry.id === "string" ? entry.id : "";
		const name =
			"name" in entry && typeof entry.name === "string" ? entry.name : "";
		const kind =
			"kind" in entry && typeof entry.kind === "string" ? entry.kind : "social";
		if (id && name) result.push({ id, name, kind });
	}
	return result;
}

function load(): Promise<AuthMethods> {
	return fetch("/api/setup", {
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
	})
		.then(async (response) => {
			if (!response.ok) throw new Error("Auth methods unavailable");
			const body: unknown = await response.json();
			if (
				body &&
				typeof body === "object" &&
				"authMethods" in body &&
				body.authMethods &&
				typeof body.authMethods === "object"
			) {
				const raw = body.authMethods as Record<string, unknown>;
				const methods: AuthMethods = {
					username: raw.username === true,
					anonymous: raw.anonymous === true,
					emailRecovery: raw.emailRecovery === true,
					magicLink: raw.magicLink === true,
					emailOtp: raw.emailOtp === true,
					phone: raw.phone === true,
					jwt: raw.jwt === true,
					bearer: raw.bearer === true,
					oneTimeToken: raw.oneTimeToken === true,
					multiSession: raw.multiSession === true,
					impersonation: raw.impersonation === true,
					oauthProxy: raw.oauthProxy === true,
					oauthProvider: raw.oauthProvider === true,
					oneTapClientId:
						typeof raw.oneTapClientId === "string" && raw.oneTapClientId
							? raw.oneTapClientId
							: null,
					oauthProviders: parseOAuthProviders(raw.oauthProviders),
					captcha: parseCaptchaConfig(raw.captcha ?? null),
				};
				configureCaptcha(methods.captcha);
				return methods;
			}
			configureCaptcha(null);
			return disabled;
		})
		.catch(() => {
			configureCaptcha(null);
			return disabled;
		});
}

export function useAuthMethods(): AuthMethods {
	const [methods, setMethods] = useState(disabled);
	useEffect(() => {
		let active = true;
		void load().then((value) => {
			if (active) setMethods(value);
		});
		return () => {
			active = false;
		};
	}, []);
	return methods;
}
