import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { OAuthAdmin } from "./oauth-admin";
import { UserAdmin } from "./user-admin";

it("M5/M7/N4: disables Save buttons until settings load, renders Remove buttons on broken rows, and keeps 320px-safe layout across OAuthAdmin and UserAdmin", () => {
	const html = renderToStaticMarkup(<OAuthAdmin />);
	// M5: Before /api/admin/oauth finishes loading, Save actions MUST be disabled so a failed
	// load can never overwrite saved settings with blank defaults.
	expect(html).toMatch(
		/<button[^>]*disabled=""[^>]*>[\s\S]*?Save sign-in settings<\/button>/,
	);
	expect(html).toMatch(
		/<button[^>]*disabled=""[^>]*>[\s\S]*?Save provider<\/button>/,
	);
	// M7: Every responsive form grid declares grid-cols-1 and min-w-0 for 320px viewports.
	expect(html).toContain("grid-cols-1");
	expect(html).toContain("min-w-0");
	expect(html).toContain("w-full min-w-0 sm:w-48");
	// N2: OAuth popup toggle is removed from Admin settings.
	expect(html).not.toContain("OAuth popup window");

	// N4: Broken rows render a Remove button directly in the Admin alert.
	const withBroken = renderToStaticMarkup(
		<OAuthAdmin
			initialData={{
				builtInProviders: [],
				genericKinds: ["oidc"],
				genericProviders: [],
				brokenProviders: [
					{
						id: "bad-auth0",
						kind: "generic",
						error: "Auth0 requires a valid domain",
					},
					{
						id: "github",
						kind: "social",
						error: 'Stored field "clientId" is not a string',
					},
				],
				oneTap: { enabled: false },
				oauthProxy: { enabled: false },
				sessionPolicy: {
					expiresIn: 604800,
					updateAge: 86400,
					freshAge: 86400,
					rateLimitStorage: "memory",
				},
			}}
		/>,
	);
	expect(withBroken).toContain('aria-label="Remove broken provider bad-auth0"');
	expect(withBroken).toContain('aria-label="Remove broken provider github"');

	// M7: UserAdmin "Add a person" form and its Role select constrain width at 320px.
	const userAdminHtml = renderToStaticMarkup(<UserAdmin />);
	expect(userAdminHtml).toContain("Add a person");
	expect(userAdminHtml).toMatch(
		/<form[^>]*class="[^"]*min-w-0[^"]*grid-cols-1[^"]*"/,
	);
	expect(userAdminHtml).toMatch(
		/<select[^>]*id="new-user-role"[^>]*class="[^"]*w-full min-w-0[^"]*"/,
	);
});
