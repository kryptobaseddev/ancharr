import { vi } from "vitest";

/** Synthetic Better Auth MCP keys the stub accepts, issued by the admin session user. */
export const testMcpKeys = {
	read: "ak_test-read-key",
	propose: "ak_test-propose-key",
	/** A second proposal-scope key, to prove proposals stay bound to their issuer. */
	proposeOther: "ak_test-propose-key-other",
} as const;

/** Origin every synthetic request claims; the only one the stub trusts. */
export const testOrigin = "https://hub.example.org";

const users = {
	admin: { id: "u-admin", role: "admin", banned: false },
	second: { id: "u-second", role: "admin", banned: false },
	member: { id: "u-member", role: "user", banned: false },
	banned: { id: "u-banned", role: "admin", banned: true },
};

/**
 * Replace Better Auth with synthetic cookie sessions so route tests never touch a real auth DB.
 * Call after vi.resetModules() and before importing a handler.
 */
export function stubAuth(): void {
	vi.doMock("#/lib/better-auth.server", () => ({
		OWNER_ROLE: "admin",
		authOrigin: testOrigin,
		authReady: Promise.resolve(),
		auth: {
			$context: Promise.resolve({
				isTrustedOrigin: (origin: string) => origin === testOrigin,
				adapter: {
					findOne: async ({
						model,
						where,
					}: {
						model: string;
						where: { value: unknown }[];
					}) =>
						model === "user"
							? (Object.values(users).find(
									(user) => user.id === where[0]?.value,
								) ?? null)
							: null,
				},
			}),
			api: {
				verifyApiKey: async ({ body }: { body: { key: string } }) => {
					const scope = (
						Object.keys(testMcpKeys) as (keyof typeof testMcpKeys)[]
					).find((name) => testMcpKeys[name] === body.key);
					return scope
						? {
								valid: true,
								key: {
									id: `key-${scope}`,
									name: scope,
									referenceId: users.admin.id,
									permissions: {
										mcp: scope.startsWith("propose")
											? ["read", "propose"]
											: ["read"],
									},
								},
							}
						: { valid: false, error: { code: "INVALID_API_KEY" } };
				},
				getSession: async ({ headers }: { headers: Headers }) => {
					const name = /test_session=(\w+)/.exec(
						headers.get("cookie") ?? "",
					)?.[1];
					const user = users[name as keyof typeof users];
					return user
						? {
								user: { ...user, email: `${name}@example.org`, name },
								session: {},
							}
						: null;
				},
			},
		},
	}));
}

/** Headers for a synthetic browser request carrying the named session cookie. */
export function sessionHeaders(
	session: string,
	origin: string | null = testOrigin,
): Headers {
	const headers = new Headers({ "Content-Type": "application/json" });
	if (session) headers.set("Cookie", `test_session=${session}`);
	if (origin) headers.set("Origin", origin);
	return headers;
}
