import { expect, it } from "vitest";
import { scriptPolicy } from "./csp-nonce";
import { applySecurityHeaders } from "./security-headers.server";

it("locks scripts to the page nonce and keeps the baseline directives", () => {
	const policy = scriptPolicy("abc123");
	expect(policy).toContain("script-src 'nonce-abc123' 'strict-dynamic'");
	for (const directive of [
		"frame-ancestors 'none'",
		"base-uri 'self'",
		"object-src 'none'",
		"form-action 'self'",
	])
		expect(policy).toContain(directive);
	const headers = new Headers({ "Content-Security-Policy": policy });
	applySecurityHeaders(headers, "http://localhost:3077/");
	expect(headers.get("Content-Security-Policy")).toBe(policy);
});
