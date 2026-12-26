import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AuthCaptcha } from "./auth-captcha";
import {
	AuthScreen,
	lastLoginLabel,
	SetupPasswords,
	setupPasswordError,
} from "./auth-screen";
import { SetupApproval } from "./setup-approval";

const actions = { onSample: () => undefined, onSetupComplete: () => undefined };

it("starts with owner details and explains which address signs in", () => {
	const html = renderToStaticMarkup(<AuthScreen {...actions} needsSetup />);
	expect(html).toContain("Step 1 of 2");
	expect(html).toContain(">Display name</label>");
	expect(html).not.toContain(">Username</label>");
	expect(html).toContain('for="setup-name"');
	expect(html).toContain('for="setup-email"');
	expect(html).toContain('aria-describedby="auth-intro"');
	expect(html).toContain("use this email address to sign in");
	expect(html).toContain("Continue");
	expect(html).not.toContain('name="password"');
	expect(html).not.toContain('name="setupCode"');
	expect(html).toContain("Explore sample dashboard");
});

it("accepts 12–128 characters and requires exact confirmation", () => {
	for (const length of [11, 12, 128, 129]) {
		const value = "x".repeat(length);
		expect(setupPasswordError(value, value)).toBe(
			length === 12 || length === 128 ? "" : "Use 12–128 characters.",
		);
	}
	const password = "x".repeat(12);
	const error = setupPasswordError(password, `${password} `);
	expect(error).toContain("don’t match");
	const html = renderToStaticMarkup(<SetupPasswords error={error} />);
	expect(html.match(/type="password"/g)).toHaveLength(2);
	expect(html.match(/autocomplete="new-password"/gi)).toHaveLength(2);
	expect(html).toContain('aria-label="Show passwords"');
	expect(html).toContain(
		'aria-controls="setup-password setup-confirm-password"',
	);
	expect(html).toContain('for="setup-confirm-password"');
	expect(html).toContain('aria-invalid="true"');
	expect(html).toContain('aria-describedby="setup-match-error"');
	expect(html).toContain('id="setup-match-error" role="alert"');
});

it("keeps sign-in and passkey access for an existing owner and hides forgot-password without email delivery", () => {
	const html = renderToStaticMarkup(
		<AuthScreen {...actions} needsSetup={false} />,
	);
	expect(html).toContain('id="sign-in-password"');
	expect(html).toContain(">Password</label>");
	expect(html).toContain("Use a passkey");
	expect(html).not.toContain("Forgot password?");
	expect(html).not.toContain("Step 1 of 2");
});

it("asks for the server setup code only outside local setup", () => {
	const local = renderToStaticMarkup(<SetupApproval localSetup />);
	const remote = renderToStaticMarkup(<SetupApproval localSetup={false} />);
	expect(local).not.toContain('name="setupCode"');
	expect(remote).toContain('name="setupCode"');
	expect(remote).toContain('for="setup-code"');
});

it("reuses the complete sign-in flow for account addition and labels known last-login methods", () => {
	const html = renderToStaticMarkup(
		<AuthScreen
			{...actions}
			needsSetup={false}
			onComplete={() => undefined}
			onCancel={() => undefined}
		/>,
	);
	expect(html).toContain("Add an account");
	expect(html).toContain("current account stays available");
	expect(html).toContain("Cancel account addition");
	expect(html).not.toContain("Explore sample dashboard");
	expect(html).not.toContain("Continue as guest");
	for (const [method, label] of [
		["email", "Email and password"],
		["username", "Username and password"],
		["phone", "Phone and password"],
		["passkey", "Passkey"],
		["magic-link", "Email sign-in link"],
		["email-otp", "Email one-time code"],
		["anonymous", "Guest session"],
	] as const)
		expect(lastLoginLabel(method)).toBe(label);
	expect(lastLoginLabel("unrecognized")).toBe("");
	expect(lastLoginLabel(null)).toBe("");
});

it("keeps an accessible recovery alternative beside bot verification", () => {
	const html = renderToStaticMarkup(
		<AuthCaptcha
			config={{
				provider: "cloudflare-turnstile",
				siteKey: "synthetic-sitekey",
				endpoints: ["/sign-in/email"],
			}}
		/>,
	);
	expect(html).toContain("Having trouble with bot verification?");
	expect(html).toContain("Use a passkey when available");
	expect(html).toContain("<fieldset");
	expect(html).toContain("Cloudflare Turnstile verification");
	expect(html).not.toContain("<script");
});
