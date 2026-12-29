import { createFileRoute } from "@tanstack/react-router";
import { keepResponsePolicy } from "#/lib/auth-request.server";
import {
	handleDeviceDecision,
	handleDevicePage,
} from "#/lib/device-authorization.server";

export const Route = createFileRoute("/device")({
	server: {
		handlers: {
			GET: async ({ request }) =>
				keepResponsePolicy(await handleDevicePage(request)),
			POST: async ({ request }) =>
				keepResponsePolicy(await handleDeviceDecision(request)),
		},
	},
});
