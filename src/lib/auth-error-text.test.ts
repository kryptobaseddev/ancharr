import { expect, it } from "vitest";
import { authErrorText } from "./auth-error-text";

it("says in plain words why a sign-in or link was refused", () => {
	expect(authErrorText("account_not_linked")).toContain("Access links");
	expect(authErrorText("signup_disabled")).toContain("Access links");
	expect(authErrorText("email_does_not_match")).toContain(
		"different email address",
	);
	expect(authErrorText("state_mismatch")).toContain("did not finish");
	for (const link of ["INVALID_TOKEN", "EXPIRED_TOKEN", "<b>x</b>"])
		expect(authErrorText(link)).toContain("invalid or expired");
});
