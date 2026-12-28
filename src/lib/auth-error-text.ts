const notLinked =
	"This sign-in is not linked to an Ancharr account. Sign in the usual way, then link it under Account → Access links.";

/** Better Auth's error code in the address after a refused sign-in or link, in plain words. */
export function authErrorText(code: string): string {
	switch (code) {
		case "account_not_linked":
		case "signup_disabled":
		case "new_user_signup_disabled":
			return notLinked;
		case "email_not_verified":
			return "Your email address was not confirmed in Ancharr yet. Try again. If it is refused again, sign in the usual way and confirm your email under Account.";
		case "unable_to_link_account":
			return "The account could not be linked. Check that the provider has confirmed your email address, then try again.";
		case "email_does_not_match":
			return "The account at the provider has a different email address than your Ancharr account, so it was not linked.";
		case "account_already_linked_to_different_user":
			return "This account at the provider is already linked to another person here.";
		case "access_denied":
			return "The sign-in was cancelled at the provider.";
	}
	return /^(state_|please_restart|no_code|invalid_code|oauth_|unable_to_|email_not_found|issuer_|nonce_|no_callback_url|invalid_callback_request|internal_server_error)/.test(
		code,
	)
		? "The sign-in at the provider did not finish. Try again."
		: "This sign-in or reset link is invalid or expired. Request a new link.";
}
