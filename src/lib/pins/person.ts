/**
 * The ways a person signs in at a screen. Every session records the path that made it; one made in
 * any other way, such as by an approved device code, is a machine's and can never use a PIN.
 */
const personPaths = [
	/^\/sign-in\/(email|username|phone-number|email-otp|social)$/,
	/^\/passkey\/verify-authentication$/,
	/^\/magic-link\/verify$/,
	/^\/one-tap\/callback$/,
	/^\/oauth-proxy-callback$/,
	/^\/(oauth2\/)?callback\//,
];
/** The second step of a sign-in, or a change of an open session: it depends on whether there is one. */
const secondFactor = /^\/two-factor\/verify-/;

export const madeByPerson = (path: string | null | undefined): boolean =>
	!!path &&
	(secondFactor.test(path) || personPaths.some((known) => known.test(path)));

/**
 * What a new session records. A sign-in is its own origin. Everything else that makes a session
 * while one is open, such as a new password or a first authenticator, replaces that session, so the
 * new one stays what the old one was.
 */
export function sessionOrigin(
	path: string | undefined,
	replaced: { madeBy?: string | null } | undefined,
): string | null {
	const signIn = !!path && personPaths.some((known) => known.test(path));
	return replaced && !signIn ? (replaced.madeBy ?? null) : (path ?? null);
}
