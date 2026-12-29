import { detectPlatform } from "@tanstack/react-hotkeys";
import { createIsomorphicFn } from "@tanstack/react-start";
import {
	getRequestHeader,
	getResponseHeader,
	setResponseHeader,
} from "@tanstack/react-start/server";

/**
 * The platform shortcut labels are written for: the visitor's user agent on the server, the
 * browser itself on a client navigation, so moving between pages asks the server nothing.
 */
export const hotkeysPlatform = createIsomorphicFn()
	.server(() => {
		const vary = (getResponseHeader("Vary") ?? "")
			.split(",")
			.map((token) => token.trim())
			.filter(Boolean);
		if (
			!vary.includes("*") &&
			!vary.some((token) => token.toLowerCase() === "user-agent")
		)
			setResponseHeader("Vary", [...vary, "User-Agent"].join(", "));
		return detectPlatform(getRequestHeader("user-agent"));
	})
	.client(() => detectPlatform());
