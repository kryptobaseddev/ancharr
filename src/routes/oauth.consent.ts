import { createFileRoute } from "@tanstack/react-router";
import { keepResponsePolicy } from "#/lib/auth-request.server";
import {
	handleOAuthConsentPage,
	handleOAuthConsentSubmit,
} from "#/lib/oauth-consent.server";

export const Route = createFileRoute("/oauth/consent")({
	server: {
		handlers: {
			GET: async ({ request }) =>
				keepResponsePolicy(await handleOAuthConsentPage(request)),
			POST: async ({ request }) =>
				keepResponsePolicy(await handleOAuthConsentSubmit(request)),
		},
	},
});
