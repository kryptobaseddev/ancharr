import { expect, it } from "vitest";
import { applySecurityHeaders } from "./security-headers.server";

it("adds the baseline headers and no HSTS over plain http on the LAN", () => {
	const headers = new Headers();
	applySecurityHeaders(headers, "http://192.0.2.10:3077/");
	expect(headers.get("Content-Security-Policy")).toContain(
		"frame-ancestors 'none'",
	);
	expect(headers.get("X-Frame-Options")).toBe("DENY");
	expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(headers.get("Referrer-Policy")).toBe("same-origin");
	expect(headers.has("Strict-Transport-Security")).toBe(false);
});

it("adds HSTS over https and keeps headers a route already set", () => {
	const headers = new Headers({
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
	});
	applySecurityHeaders(headers, "https://hub.example.test/api/health");
	expect(headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
	expect(headers.get("Referrer-Policy")).toBe("no-referrer");
	expect(headers.get("Cache-Control")).toBe("no-store");
});
