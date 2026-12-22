import { createIsomorphicFn } from "@tanstack/react-start";
import {
	getResponseHeader,
	setResponseHeader,
} from "@tanstack/react-start/server";

/** Script policy for a production page: only scripts carrying this response's nonce run. */
export function scriptPolicy(nonce: string): string {
	return `script-src 'nonce-${nonce}' 'strict-dynamic'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'`;
}

/**
 * The nonce TanStack Router stamps on its inline and module scripts. Created once per server
 * response and sent in its CSP header; the browser build gets none. Dev servers inject their
 * own unstamped scripts, so only production pages lock scripts down.
 */
export const pageNonce = createIsomorphicFn()
	.server((): string | undefined => {
		if (!import.meta.env.PROD) return undefined;
		const existing = String(getResponseHeader("Content-Security-Policy") ?? "");
		const reused = /'nonce-([A-Za-z0-9_-]+)'/.exec(existing)?.[1];
		if (reused) return reused;
		const bytes = crypto.getRandomValues(new Uint8Array(18));
		const nonce = btoa(String.fromCharCode(...bytes))
			.replaceAll("+", "-")
			.replaceAll("/", "_");
		setResponseHeader("Content-Security-Policy", scriptPolicy(nonce));
		return nonce;
	})
	.client((): string | undefined => undefined);
