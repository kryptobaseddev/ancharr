/** An application's signed request that brought the browser to the sign-in page. */
export type OAuthRequest = { expiresAt: number };

/** The signed request in a query, or null. Only the server can tell whether its signature is good. */
export function readOAuthRequest(search: string): OAuthRequest | null {
	const params = new URLSearchParams(search);
	const expiresAt = Number(params.get("exp")) * 1000;
	return params.has("sig") &&
		params.has("ba_param") &&
		params.has("client_id") &&
		expiresAt > 0
		? { expiresAt }
		: null;
}

/** Leave the request behind, so later sign-ins and sign-outs no longer carry it. */
export function dropOAuthRequest(): void {
	window.history.replaceState(
		window.history.state,
		"",
		`${window.location.pathname}${window.location.hash}`,
	);
}
