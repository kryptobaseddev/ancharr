import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthClientsAdmin } from "./oauth-clients-admin";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: () => ({
			data: { user: { email: "owner@example.test" } },
			refetch: vi.fn(async () => undefined),
		}),
	},
}));
vi.mock("./fresh-session", async (original) => ({
	...(await original<typeof import("./fresh-session")>()),
	FreshSessionDialog: () => null,
}));

const client = {
	client_id: "client-1",
	client_name: "Reader",
	disabled: false,
	created_at: "2026-12-28T00:00:00.000Z",
	application_type: "web",
	token_endpoint_auth_method: "client_secret_basic",
	redirect_uris: ["https://client.example.test/callback"],
	grant_types: ["authorization_code", "refresh_token"],
	scopes: ["openid", "ancharr:read"],
	resources: ["http://localhost:3000/api/oauth/resource"],
	dpop_bound_access_tokens: true,
	requires_consent: true,
};

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
});

async function show(provider = true) {
	let allowed = false;
	const writes: string[] = [];
	vi.stubGlobal("navigator", {
		onLine: true,
		clipboard: { writeText: vi.fn() },
	});
	vi.stubGlobal("window", { confirm: () => true });
	vi.stubGlobal(
		"FormData",
		class {
			get(name: string) {
				return (
					{
						client_name: "New client",
						redirect_uris: "https://new.example.test/callback",
						auth_method: "client_secret_basic",
					}[name] ?? null
				);
			}
		},
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: unknown, init?: RequestInit) => {
			if (String(input).includes("/api/setup"))
				return Response.json({ authMethods: { oauthProvider: provider } });
			const method = init?.method ?? "GET";
			if (method === "GET") return Response.json({ clients: [client] });
			writes.push(String(init?.body));
			if (!allowed)
				return Response.json(
					{ code: "SESSION_NOT_FRESH", error: "Sign in again" },
					{ status: 403 },
				);
			return Response.json(
				{ client_id: "client-2", client_secret: "shown-once" },
				{ status: 201 },
			);
		}),
	);
	await act(async () => {
		tree = create(<OAuthClientsAdmin />);
	});
	return {
		writes,
		allow: () => {
			allowed = true;
		},
	};
}

it("shows client resource boundaries and retries a stale-session create", async () => {
	const { writes, allow } = await show();
	const { FreshSessionDialog } = await import("./fresh-session");
	const text = () => JSON.stringify(tree?.toJSON());
	expect(text()).toContain("Reader");
	expect(text()).toContain("Consent required");
	expect(text()).toContain("DPoP required");
	expect(text()).toContain("http://localhost:3000/api/oauth/resource");
	expect(text()).toContain("never approve changes");
	expect(text()).not.toContain("shown-once");
	await act(async () =>
		tree?.root.findByType("form").props.onSubmit({
			preventDefault() {},
			currentTarget: { reset() {} },
		}),
	);
	expect(tree?.root.findAllByType(FreshSessionDialog)).toHaveLength(1);
	await act(async () => {
		allow();
		await tree?.root.findByType(FreshSessionDialog).props.onVerified();
	});
	expect(writes).toHaveLength(2);
	expect(writes[0]).toBe(writes[1]);
	expect(text()).toContain("shown-once");
	expect(text()).toContain("It will not be shown again");
});

it("stays hidden and does not query client administration when the provider is off", async () => {
	await show(false);
	expect(tree?.toJSON()).toBeNull();
	expect(fetch).toHaveBeenCalledTimes(1);
});
