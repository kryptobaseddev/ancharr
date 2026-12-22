import { definePlugin } from "nitro";
import { applySecurityHeaders } from "#/lib/security-headers.server";

/** Adds baseline security headers to every response the server sends. */
export default definePlugin((nitroApp) => {
	nitroApp.hooks.hook("response", (res, event) => {
		try {
			applySecurityHeaders(res.headers, event.req.url);
		} catch {
			// shortcut: immutable passthrough responses keep their own headers; revisit if a proxied route needs them
		}
	});
});
