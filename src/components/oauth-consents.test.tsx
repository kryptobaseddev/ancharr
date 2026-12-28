import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthConsents } from "./oauth-consents";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const consent = {
	consent_id: "consent-1",
	client_id: "client-1",
	client_name: "Reader",
	scopes: ["openid", "offline_access", "ancharr:read"],
	resources: ["http://localhost:3000/api/oauth/resource"],
	offline_access: true,
	dpop_bound_access_tokens: true,
	active_token_count: 2,
	active_expires_at: "2026-12-29T00:00:00.000Z",
	updated_at: "2026-12-28T00:00:00.000Z",
};

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
});

it("renders delegated access and revokes a connected app with live feedback", async () => {
	const writes: string[] = [];
	vi.stubGlobal("navigator", { onLine: true });
	vi.stubGlobal("window", { confirm: () => true });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_: unknown, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "GET")
				return Response.json({ consents: [consent] });
			writes.push(String(init?.body));
			return Response.json({ client_id: "client-1", status: "revoked" });
		}),
	);
	await act(async () => {
		tree = create(<OAuthConsents />);
	});
	const text = () => JSON.stringify(tree?.toJSON());
	expect(text()).toContain("Reader");
	expect(text()).toContain("ancharr:read");
	expect(text()).toContain("http://localhost:3000/api/oauth/resource");
	expect(text()).toContain("Offline access");
	expect(text()).toContain("DPoP-bound");
	expect(text()).toContain("2 active tokens");
	expect(text()).toContain("never approve changes");
	const button = tree?.root
		.findAllByType("button")
		.find(({ props }) => /Revoke access/.test(String(props.children)));
	await act(async () => button?.props.onClick());
	expect(writes).toEqual(['{"client_id":"client-1","consent_id":"consent-1"}']);
	expect(text()).toContain("Revoked access for Reader");
	expect(text()).toContain("You have not allowed any application");
});

it("shows an accessible error when connected apps cannot load", async () => {
	vi.stubGlobal("navigator", { onLine: true });
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({}, { status: 500 })),
	);
	await act(async () => {
		tree = create(<OAuthConsents />);
	});
	const alert = tree?.root.findByProps({ role: "alert" });
	expect(String(alert?.children)).toContain(
		"Could not load connected applications",
	);
});
