import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { admin, twoFactor } from "better-auth/plugins";
import { z } from "zod";
import { dbPath, sqlite } from "#/db";
import { readJson } from "#/lib/json.server";
import { lastAdminGuard } from "#/lib/last-admin.server";
import {
	clientAddressHeader,
	guardedAuthPaths,
	limitSetupRequest,
} from "#/lib/rate-limit.server";
import { initializeWizard, wizardEnabled } from "#/lib/setup-wizard.server";

/** Role given to the first owner; the admin plugin treats it as the only admin role. */
export const OWNER_ROLE = "admin";

const url = new URL(
	process.env.BETTER_AUTH_URL?.trim() ||
		`http://localhost:${process.env.PORT || 3077}`,
);
// WebAuthn rejects IP relying parties, so loopback addresses become localhost.
if (/^(127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname))
	url.hostname = "localhost";
if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
	throw new Error(
		"BETTER_AUTH_URL must use a hostname: passkeys reject IP addresses",
	);
}
/** The only origin allowed to call auth and setup endpoints. */
export const authOrigin = url.origin;
// A remote BETTER_AUTH_URL means requests arrive through a proxy, so the peer address proves nothing.
const localOrigin = url.hostname === "localhost";

/** Use BETTER_AUTH_SECRET when set, else a random secret created once beside the database. */
function authSecret(): string {
	let secret = process.env.BETTER_AUTH_SECRET?.trim();
	if (!secret) {
		const file = path.join(path.dirname(dbPath), ".better-auth-secret");
		try {
			fs.writeFileSync(file, randomBytes(32).toString("base64url"), {
				flag: "wx",
				mode: 0o600,
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		secret = fs.readFileSync(file, "utf8").trim();
	}
	if (secret.length < 32) throw new Error("Better Auth secret is too short");
	return secret;
}

const options = {
	appName: "Ancharr",
	baseURL: authOrigin,
	secret: authSecret(),
	database: sqlite,
	trustedOrigins: [authOrigin],
	telemetry: { enabled: false },
	// Better Auth limits by the address Ancharr found and leaves Ancharr's own paths to it.
	advanced: { ipAddress: { ipAddressHeaders: [clientAddressHeader] } },
	rateLimit: {
		customRules: Object.fromEntries(
			guardedAuthPaths.map((path) => [path, false as const]),
		),
	},
	emailAndPassword: {
		enabled: true,
		// Only /api/setup creates the first owner; admins create everyone else.
		disableSignUp: true,
		minPasswordLength: 12,
		maxPasswordLength: 128,
	},
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			// Keys are issued only through Ancharr's owner-only routes calling auth.api.
			if (ctx.request && ctx.path.startsWith("/api-key")) {
				throw new APIError("FORBIDDEN", {
					message: "API keys are managed by Ancharr",
				});
			}
		}),
	},
	plugins: [
		admin({ defaultRole: "user", adminRoles: [OWNER_ROLE] }),
		twoFactor({ issuer: "Ancharr" }),
		passkey({ rpID: url.hostname, rpName: "Ancharr", origin: authOrigin }),
		apiKey({ enableSessionForAPIKeys: false }),
		{
			id: "ancharr-last-admin",
			hooks: {
				before: [{ matcher: () => true, handler: lastAdminGuard(OWNER_ROLE) }],
			},
		},
	],
} satisfies BetterAuthOptions;

/** The Better Auth server instance; await {@link authReady} before calling it. */
export const auth = betterAuth(options);

/** A signed-in user and session as returned by auth.api.getSession. */
export type AuthSession = typeof auth.$Infer.Session;

/** Resolves once Better Auth's tables exist; additive and safe to repeat on every boot. */
export const authReady: Promise<void> = getMigrations(options)
	.then((m) => m.runMigrations())
	.then(() => {
		keepActiveAdminInvariant();
		releaseStrandedClaim();
		initializeWizard(needsSetup());
		if (needsSetup()) setupCode();
	});
authReady.catch((error) =>
	console.error("Better Auth migration failed", error),
);

sqlite.exec(
	"CREATE TABLE IF NOT EXISTS ancharr_owner_setup (id INTEGER PRIMARY KEY CHECK (id = 1), claimed_at INTEGER NOT NULL DEFAULT (unixepoch()))",
);

/**
 * Database backstop for lastAdminGuard: SQLite serializes writers, so concurrent demotions,
 * bans or removals cannot both pass and leave no active admin. Promotions and setup are untouched.
 */
function keepActiveAdminInvariant(): void {
	const active = (row: string) =>
		`(${row}.banned IS NOT 1 AND (',' || REPLACE(COALESCE(${row}.role, ''), ' ', '') || ',') LIKE '%,${OWNER_ROLE},%')`;
	const lastAdminLeft = `${active("OLD")} AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id <> OLD.id AND ${active("u")})`;
	const abort =
		"BEGIN SELECT RAISE(ABORT, 'Keep at least one active admin'); END";
	sqlite.exec(`
		CREATE TRIGGER IF NOT EXISTS ancharr_keep_admin_update BEFORE UPDATE OF role, banned ON "user"
		WHEN ${lastAdminLeft} AND NOT ${active("NEW")} ${abort};
		CREATE TRIGGER IF NOT EXISTS ancharr_keep_admin_delete BEFORE DELETE ON "user"
		WHEN ${lastAdminLeft} ${abort};
	`);
}

/** Drop a setup claim left by a crash before the owner was created; never touches users. */
function releaseStrandedClaim(): void {
	sqlite
		.prepare(
			'DELETE FROM ancharr_owner_setup WHERE NOT EXISTS (SELECT 1 FROM "user")',
		)
		.run();
}

function needsSetup(): boolean {
	return !sqlite
		.prepare(
			'SELECT 1 FROM ancharr_owner_setup UNION ALL SELECT 1 FROM "user" LIMIT 1',
		)
		.get();
}

// One immediate transaction so concurrent requests cannot both claim enrollment.
const claimSetup = sqlite.transaction(
	() =>
		needsSetup() &&
		sqlite
			.prepare("INSERT OR IGNORE INTO ancharr_owner_setup (id) VALUES (1)")
			.run().changes === 1,
);

const ownerBody = z
	.object({
		name: z.string().trim().min(1).max(100),
		email: z.email().max(254),
		password: z.string().min(12).max(128),
		setupCode: z.string().max(64).optional(),
	})
	.strict();

const json = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const codeFile = path.join(path.dirname(dbPath), ".setup-code");

/** Private fallback for installations without a local enrollment window. */
function setupCode(): string {
	try {
		fs.writeFileSync(codeFile, randomBytes(18).toString("base64url"), {
			flag: "wx",
			mode: 0o600,
		});
		console.info(`First-owner setup code written to ${codeFile}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return fs.readFileSync(codeFile, "utf8").trim();
}

function codeMatches(given: string | undefined): boolean {
	if (!given) return false;
	const expected = Buffer.from(setupCode());
	const actual = Buffer.from(given.trim());
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const proxyHeaders = [
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-real-ip",
];

/** The proxy must preserve Host and overwrite X-Forwarded-Proto at TLS termination. */
function isSetupOrigin(request: Request): boolean {
	const site = request.headers.get("sec-fetch-site");
	if (
		request.headers.get("origin") !== authOrigin ||
		(site !== null && site !== "same-origin")
	)
		return false;
	const target = new URL(request.url);
	if (localOrigin)
		return (
			target.hostname === "localhost" &&
			!proxyHeaders.some((name) => request.headers.has(name))
		);
	const proto = request.headers.get("x-forwarded-proto");
	return (
		url.protocol === "https:" &&
		target.host === url.host &&
		(request.headers.get("host") ?? target.host) === url.host &&
		(proto === null ? target.protocol === "https:" : proto === "https")
	);
}

const lanFile = path.join(path.dirname(dbPath), ".lan-setup.sha256");

// A trusted TLS proxy vouches for the LAN peer. Never infer locality from forwarded addresses.
function localSetup(request: Request): boolean {
	const proof = request.headers.get("x-ancharr-enrollment");
	if (
		!proof ||
		!/^[a-f0-9]{64}$/.test(proof) ||
		url.protocol !== "https:" ||
		localOrigin ||
		new URL(request.url).host !== url.host ||
		request.headers.get("x-forwarded-proto") !== "https"
	)
		return false;
	try {
		const expected = fs.readFileSync(lanFile, "utf8").trim();
		return (
			/^[a-f0-9]{64}$/.test(expected) &&
			timingSafeEqual(
				Buffer.from(expected, "hex"),
				createHash("sha256").update(proof).digest(),
			)
		);
	} catch {
		return false;
	}
}

export async function handleSetup(request: Request): Promise<Response> {
	await authReady;
	if (request.method === "GET") {
		const pending = needsSetup() && wizardEnabled();
		return json({
			needsSetup: pending,
			...(pending && localSetup(request) && { localSetup: true }),
		});
	}
	if (request.method !== "POST")
		return json({ error: "Method not allowed" }, 405);
	const limited = limitSetupRequest();
	if (limited) return limited;
	if (!isSetupOrigin(request)) {
		return json(
			{
				error: localOrigin
					? "Setup is only available from this machine"
					: "Open the configured HTTPS address to create the first owner",
			},
			403,
		);
	}
	const body = await readJson(request, 4096).catch((error: unknown) =>
		error instanceof Response ? error : null,
	);
	if (body instanceof Response && body.status === 413) return body;
	const parsed = ownerBody.safeParse(body);
	if (!parsed.success) return json({ error: "Invalid owner details" }, 400);
	const { setupCode: given, ...owner } = parsed.data;
	if (!needsSetup()) return json({ error: "Owner already exists" }, 409);
	if (!wizardEnabled())
		return json({ error: "First-run setup is disabled on this server." }, 403);
	if (!localSetup(request) && !codeMatches(given))
		return json(
			{
				error:
					"Enter the setup code from the .setup-code file beside the database",
				codeRequired: true,
			},
			403,
		);
	if (!claimSetup.immediate())
		return json({ error: "Owner already exists" }, 409);
	try {
		const { user } = await auth.api.createUser({
			body: { ...owner, role: OWNER_ROLE },
		});
		fs.rmSync(codeFile, { force: true });
		fs.rmSync(lanFile, { force: true });
		return json(
			{
				user: {
					id: user.id,
					email: user.email,
					name: user.name,
					role: user.role,
				},
			},
			201,
		);
	} catch (error) {
		// Release the claim so a failed attempt never locks the owner out.
		releaseStrandedClaim();
		if (error instanceof APIError)
			return json({ error: "Could not create owner" }, 400);
		throw error;
	}
}
