/**
 * Baseline browser protections for every response. CSP limits framing, plugins, base URLs
 * and form targets only: TanStack Start hydrates with inline scripts, so script-src needs a
 * nonce before it can be locked down.
 */
const BASELINE: Record<string, string> = {
	"Content-Security-Policy":
		"frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
	"X-Frame-Options": "DENY",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "same-origin",
	"Cross-Origin-Opener-Policy": "same-origin",
	"Permissions-Policy":
		"camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

/** Adds missing baseline headers; a header a route already set is kept. HSTS only over https. */
export function applySecurityHeaders(
	headers: Headers,
	requestUrl: string,
): void {
	for (const [name, value] of Object.entries(BASELINE)) {
		if (!headers.has(name)) headers.set(name, value);
	}
	if (
		new URL(requestUrl).protocol === "https:" &&
		!headers.has("Strict-Transport-Security")
	) {
		headers.set("Strict-Transport-Security", "max-age=31536000");
	}
}
