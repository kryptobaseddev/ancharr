import { detectPlatform } from "@tanstack/react-hotkeys";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

export function hotkeysPlatformForRequest(request: Request) {
	return detectPlatform(request.headers.get("user-agent"));
}

export const getHotkeysPlatform = createServerFn({ method: "GET" }).handler(
	() => hotkeysPlatformForRequest(getRequest()),
);
