import { APIError } from "better-auth/api";
import { isPasswordCompromised } from "better-auth/plugins/haveibeenpwned";

const modes = ["disabled", "allow-offline", "required"] as const;
export type HibpMode = (typeof modes)[number];

/**
 * Default OFF in all environments so a self-hosted hub never contacts an external service
 * unless explicitly opted in via ANCHARR_HIBP_MODE or Admin Settings.
 */
const configured = process.env.ANCHARR_HIBP_MODE?.trim();
const envMode: HibpMode = (configured || "disabled") as HibpMode;
if (!modes.includes(envMode)) {
	throw new Error(
		"ANCHARR_HIBP_MODE must be disabled, allow-offline, or required",
	);
}

export function defaultHibpMode(): HibpMode {
	return envMode;
}

const passwordPaths = new Set([
	"/sign-up/email",
	"/change-password",
	"/reset-password",
	"/email-otp/reset-password",
	"/phone-number/reset-password",
	"/admin/create-user",
	"/admin/set-user-password",
]);

export async function checkBreachedPassword(
	path: string,
	body: unknown,
	overrideMode?: HibpMode,
): Promise<void> {
	const mode = overrideMode ?? envMode;
	if (
		mode === "disabled" ||
		!passwordPaths.has(path) ||
		!body ||
		typeof body !== "object"
	)
		return;
	const candidate =
		("newPassword" in body && typeof body.newPassword === "string"
			? body.newPassword
			: undefined) ??
		("password" in body && typeof body.password === "string"
			? body.password
			: undefined);
	if (!candidate) return;
	let compromised: boolean;
	try {
		compromised = await isPasswordCompromised(candidate);
	} catch {
		if (mode === "required")
			throw new APIError("SERVICE_UNAVAILABLE", {
				code: "PASSWORD_CHECK_UNAVAILABLE",
				message:
					"Password breach checking is unavailable. Try again when online.",
			});
		return;
	}
	if (compromised)
		throw APIError.from("BAD_REQUEST", {
			code: "PASSWORD_COMPROMISED",
			message:
				"This password appears in a known breach. Choose a different password.",
		});
}
