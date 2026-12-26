import { expect, it } from "vitest";
import { isFreshSessionError } from "./fresh-session";

it("recognizes only Better Auth fresh-session errors", () => {
	expect(isFreshSessionError({ code: "SESSION_NOT_FRESH" })).toBe(true);
	expect(isFreshSessionError({ code: "INVALID_PASSWORD" })).toBe(false);
	expect(isFreshSessionError({ message: "SESSION_NOT_FRESH" })).toBe(false);
	expect(isFreshSessionError(null)).toBe(false);
});
