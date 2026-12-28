import { expect, it } from "vitest";
import { readOAuthRequest } from "./oauth-request";

const signed = (exp: number) =>
	`?client_id=app&state=1&exp=${exp}&ba_param=client_id&ba_param=exp&sig=abc`;

it("recognises a signed request and when it expires, also one that already has", () => {
	expect(readOAuthRequest(signed(1_900_000_000))?.expiresAt).toBe(
		1_900_000_000_000,
	);
	// The hub tells the person that this one expired.
	expect(readOAuthRequest(signed(1))?.expiresAt).toBe(1000);
	for (const search of [
		"",
		"?error=access_denied",
		"?client_id=app&exp=1900000000",
		"?client_id=app&ba_param=exp&sig=abc",
	])
		expect(readOAuthRequest(search)).toBeNull();
});
