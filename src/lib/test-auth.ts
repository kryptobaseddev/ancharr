import type Database from "better-sqlite3";
import { vi } from "vitest";
import type { AuthSession } from "#/lib/better-auth.server";
import type { OwnerAct, OwnerProof } from "#/lib/owner-proof.server";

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
 * The sessions work in the home organization, or in none with null.
 * Call after vi.resetModules() and before importing a handler.
 */
export function stubAuth(activeOrganizationId: string | null = "home"): void {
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
								session: { activeOrganizationId },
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
	const headers = new Headers({
		"Content-Type": "application/json",
		// As every browser tab sends it.
		"X-Ancharr-Expected-Organization": "home",
	});
	if (session) headers.set("Cookie", `test_session=${session}`);
	if (origin) headers.set("Origin", origin);
	return headers;
}

/** The same synthetic users and keys as rows, for knowledge writes that re-check their author. */
export function seedAccounts(sqlite: Database.Database): void {
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER);
		CREATE TABLE IF NOT EXISTS apikey (id TEXT PRIMARY KEY, referenceId TEXT, permissions TEXT, expiresAt TEXT, enabled INTEGER);
	`);
	const user = sqlite.prepare('INSERT OR IGNORE INTO "user" VALUES (?,?,?)');
	for (const { id, role, banned } of Object.values(users))
		user.run(id, role, Number(banned));
	const key = sqlite.prepare(
		"INSERT OR IGNORE INTO apikey VALUES (?,?,?,NULL,1)",
	);
	for (const scope of Object.keys(testMcpKeys))
		key.run(
			`key-${scope}`,
			users.admin.id,
			JSON.stringify({
				mcp: scope.startsWith("propose") ? ["read", "propose"] : ["read"],
			}),
		);
}

/**
 * What a handler would hold for the test's signed-in user, or for the one named. Undefined when
 * nobody is signed in, as in a tool call or a background run.
 */
export async function testProof(
	act: OwnerAct,
	id?: string,
): Promise<OwnerProof> {
	const { runAsSignedInUser, signedInUserId } = await import(
		"#/lib/audit-context.server"
	);
	const auth = await import("#/lib/auth.server");
	const { proveOwner } = await import("#/lib/owner-proof.server");
	const userId = id ?? signedInUserId();
	if (!userId) return undefined as unknown as OwnerProof;
	const authorized = vi
		.spyOn(auth, "isAuthorizedAdmin")
		.mockReturnValueOnce(true);
	try {
		const session = { user: { id: userId } } as AuthSession;
		if (!id) return proveOwner(session, act);
		// A request of its own that never ends, for a test that names the user.
		let proof: OwnerProof | undefined;
		void runAsSignedInUser(session, () => {
			proof = proveOwner(session, act);
			return new Promise(() => undefined);
		});
		return proof as unknown as OwnerProof;
	} finally {
		authorized.mockRestore();
	}
}

/** Make these the approved ranges, as if the synthetic owner had approved exactly them. */
export function seedApprovedRanges(
	sqlite: Database.Database,
	cidrs: string[],
): void {
	sqlite.exec("DELETE FROM approved_ranges");
	const add = sqlite.prepare(
		"INSERT INTO approved_ranges (cidr, kind, approved_by, approved_at) VALUES (?,?,?,?)",
	);
	for (const cidr of cidrs)
		add.run(
			cidr,
			cidr.startsWith("100.") ? "tailscale" : "lan",
			users.admin.id,
			Date.now(),
		);
}

/** Merge records into the live knowledge base as the synthetic owner. Needs seedAccounts. */
export async function editKnowledge(
	// Loose on purpose: the import validates it, and refusing bad records is part of what is tested.
	patch: { inventory?: object; facts?: object[] },
): Promise<void> {
	const { importKnowledgeBase } = await import("#/lib/kb/engine.server");
	await importKnowledgeBase(
		{ version: 1, inventory: {}, facts: [], ...patch },
		await testProof("import", users.admin.id),
	);
}
