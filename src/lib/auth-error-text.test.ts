import { expect, it } from "vitest";
import { authErrorText } from "./auth-error-text";

it("says in plain words why a sign-in or link was refused", () => {
	expect(authErrorText("account_not_linked")).toContain("Access links");
	expect(authErrorText("signup_disabled")).toContain("Access links");
	expect(authErrorText("email_does_not_match")).toContain(
		"different email address",
	);
	expect(authErrorText("new_user_signup_disabled")).toContain("Access links");
	expect(authErrorText("email_not_verified")).toContain(
		"not confirmed in Ancharr",
	);
	expect(authErrorText("unable_to_link_account")).toContain(
		"provider has confirmed your email",
	);
	for (const failed of ["state_mismatch", "issuer_mismatch", "no_callback_url"])
		expect(authErrorText(failed)).toContain("did not finish");
	for (const link of ["INVALID_TOKEN", "EXPIRED_TOKEN", "<b>x</b>"])
		expect(authErrorText(link)).toContain("invalid or expired");
});
