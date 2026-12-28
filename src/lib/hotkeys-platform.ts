import { detectPlatform } from "@tanstack/react-hotkeys";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";

/**
 * The platform shortcut labels are written for: the visitor's user agent on the server, the
 * browser itself on a client navigation, so moving between pages asks the server nothing.
 */
export const hotkeysPlatform = createIsomorphicFn()
	.server(() => detectPlatform(getRequestHeader("user-agent")))
	.client(() => detectPlatform());
