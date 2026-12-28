import { randomUUID } from "node:crypto";
import {
	closeOrganization,
	controlSqlite,
	currentOrganization,
	HOME_ORGANIZATION,
	organizationIds,
	retireOrganization,
	runInOrganization,
	sqlite,
} from "#/db";
import {
	builtInRoles,
	type OrganizationAccess,
	type OrganizationInvitation,
	type OrganizationMember,
	type OrganizationSnapshot,
	organizationRoles,
	roleNames,
} from "#/lib/organization-access";

/*
 * Who may do what in which organization. Every question is answered from the main database at the
 * moment it is asked, so a removed member or a changed role counts at once.
 */

/** The admin plugin's role for people who run this server: accounts, sign-in and organizations. */
export const SERVER_ADMIN_ROLE = "admin";

interface Account {
	id: string;
	role?: string | null;
	banned?: unknown;
	isAnonymous?: unknown;
}

export const isServerAdmin = (account: { role?: string | null }): boolean =>
	roleNames(account.role ?? "").includes(SERVER_ADMIN_ROLE);

const hasTable = (name: string): boolean =>
	controlSqlite
		.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
		.get(name) !== undefined;

function roleIn(account: Account, organizationId: string): string | undefined {
	// Before the first start with organizations has migrated, everyone is in the home one.
	if (!hasTable("member"))
		return organizationId === HOME_ORGANIZATION
			? isServerAdmin(account)
				? "owner"
				: "member"
			: undefined;
	return controlSqlite
		.prepare<[string, string], string>(
			"SELECT role FROM member WHERE userId = ? AND organizationId = ?",
		)
		.pluck()
		.get(account.id, organizationId);
}

/** Whether one of these roles grants this on the hub. A role nobody knows grants nothing. */
function grants(
	role: string,
	organizationId: string,
	permission: "view" | "manage",
): boolean {
	return roleNames(role).some((name) => {
		const builtIn = builtInRoles.find((known) => known === name);
		if (builtIn)
			return organizationRoles[builtIn].authorize({ hub: [permission] })
				.success;
		const stored = controlSqlite
			.prepare<[string, string], string>(
				"SELECT permission FROM organizationRole WHERE organizationId = ? AND role = ?",
			)
			.pluck()
			.get(organizationId, name);
		return stored !== undefined && customGrants(stored).includes(permission);
	});
}

function customGrants(permission: string): unknown[] {
	try {
		const { hub } = JSON.parse(permission) as { hub?: unknown };
		return Array.isArray(hub) ? hub : [];
	} catch {
		return [];
	}
}

/** What this account may do in an organization, or undefined when it may not even look. */
export function organizationAccess(
	account: Account,
	organizationId = currentOrganization(),
): Omit<OrganizationAccess, "name"> | undefined {
	if (account.banned || account.isAnonymous) return undefined;
	const role = roleIn(account, organizationId);
	if (role === undefined || !grants(role, organizationId, "view"))
		return undefined;
	return {
		id: organizationId,
		role,
		canManage: grants(role, organizationId, "manage"),
	};
}

/** The same for an account known only by its id, such as the one that issued a key. */
export function accountAccess(
	userId: string | null | undefined,
	organizationId = currentOrganization(),
) {
	const account =
		userId &&
		(controlSqlite.prepare('SELECT * FROM "user" WHERE id = ?').get(userId) as
			| Account
			| undefined);
	return account ? organizationAccess(account, organizationId) : undefined;
}

/** Whether this signed-in person may change things in the current organization. */
export const canManageHub = (account: Account): boolean =>
	organizationAccess(account)?.canManage === true;

function memberships(userId: string) {
	return controlSqlite
		.prepare<[string, string], { id: string; name: string }>(
			"SELECT o.id, o.name FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ? ORDER BY o.id <> ?, m.createdAt, o.id",
		)
		.all(userId, HOME_ORGANIZATION);
}

/**
 * The organization a new session opens: the one the page already shows, when somebody signs in again
 * there and may still see it, else the home one, or else the first this person joined.
 */
export function defaultOrganization(
	userId: string,
	shown?: string | null,
): string | null {
	if (!hasTable("member")) return null;
	const all = memberships(userId);
	const kept = all.find(({ id }) => id === shown && accountAccess(userId, id));
	return (kept ?? all[0])?.id ?? null;
}

/**
 * The organization a session works in. One that was chosen and is no longer open to this person is
 * never swapped for another, because a page still open would then change the wrong one.
 */
export function sessionOrganization(
	account: Account,
	chosen: string | null | undefined,
): OrganizationAccess | undefined {
	if (chosen == null) return undefined;
	const access = organizationAccess(account, chosen);
	if (!access) return undefined;
	const name = hasTable("organization")
		? controlSqlite
				.prepare<[string], string>("SELECT name FROM organization WHERE id = ?")
				.pluck()
				.get(chosen)
		: undefined;
	return { ...access, name: name ?? "Home" };
}

const serverAdminSql = (row: string) =>
	`(',' || REPLACE(COALESCE(${row}.role, ''), ' ', '') || ',') LIKE '%,${SERVER_ADMIN_ROLE},%'`;
const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const newId = "lower(hex(randomblob(16)))";

/**
 * Give an installation its home organization, once: every person keeps the access they had. From
 * then on, the database itself keeps server administrators its owners, whatever changes their role.
 */
export function prepareOrganizations(): void {
	controlSqlite
		.transaction(() => {
			const { changes } = controlSqlite
				.prepare(
					`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Home', ?, ${now})`,
				)
				.run(HOME_ORGANIZATION, HOME_ORGANIZATION);
			if (changes) {
				controlSqlite
					.prepare(
						`INSERT INTO member (id, organizationId, userId, role, createdAt)
						SELECT ${newId}, ?, u.id, CASE WHEN ${serverAdminSql("u")} THEN 'owner' ELSE 'member' END, ${now}
						FROM "user" u WHERE u.isAnonymous IS NOT 1`,
					)
					.run(HOME_ORGANIZATION);
				// Whoever is signed in during the upgrade goes on where they were.
				controlSqlite
					.prepare(
						"UPDATE session SET activeOrganizationId = ? WHERE activeOrganizationId IS NULL AND userId IN (SELECT userId FROM member)",
					)
					.run(HOME_ORGANIZATION);
			}
			const own = `
				DELETE FROM member WHERE userId = NEW.id AND organizationId = '${HOME_ORGANIZATION}';
				INSERT INTO member (id, organizationId, userId, role, createdAt)
				VALUES (${newId}, '${HOME_ORGANIZATION}', NEW.id, 'owner', ${now});`;
			controlSqlite.exec(`
				CREATE UNIQUE INDEX IF NOT EXISTS ancharr_member_once ON member(organizationId, userId);
				CREATE TRIGGER IF NOT EXISTS ancharr_home_owner_insert AFTER INSERT ON "user"
				WHEN ${serverAdminSql("NEW")} BEGIN ${own} END;
				CREATE TRIGGER IF NOT EXISTS ancharr_home_owner_promote AFTER UPDATE OF role ON "user"
				WHEN ${serverAdminSql("NEW")} AND NOT ${serverAdminSql("OLD")} BEGIN ${own} END;
				CREATE TRIGGER IF NOT EXISTS ancharr_home_owner_demote AFTER UPDATE OF role ON "user"
				WHEN ${serverAdminSql("OLD")} AND NOT ${serverAdminSql("NEW")} BEGIN
					UPDATE member SET role = 'member' WHERE userId = NEW.id AND organizationId = '${HOME_ORGANIZATION}';
				END;
			`);
		})
		.immediate();
}

/** Add a new account to the organization its creator works in, or to the home one. */
export function joinCreatorsOrganization(
	account: Account,
	creator?: { user: Account; organizationId?: string | null },
): void {
	if (account.isAnonymous || isServerAdmin(account)) return;
	const chosen =
		creator && sessionOrganization(creator.user, creator.organizationId);
	// Nobody adds people to an organization they only look at. The account then waits for an invitation.
	if (creator && !chosen?.canManage) return;
	controlSqlite
		.prepare(
			`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ${now})`,
		)
		.run(randomUUID(), chosen?.id ?? HOME_ORGANIZATION, account.id);
}

/** Why this change to a member is refused, or undefined. */
export function memberChangeRefusal(
	organizationId: string,
	userId: string,
): string | undefined {
	const account = controlSqlite
		.prepare('SELECT role FROM "user" WHERE id = ?')
		.get(userId) as { role: string | null } | undefined;
	return organizationId === HOME_ORGANIZATION &&
		account &&
		isServerAdmin(account)
		? "Server administrators always own the home organization. Change their server role first."
		: undefined;
}

/** Remove what the organizations' data holds about a deleted account. */
export function forgetAccount(userId: string): void {
	for (const id of organizationIds())
		runInOrganization(id, () =>
			sqlite
				.prepare("DELETE FROM push_subscriptions WHERE user_id = ?")
				.run(userId),
		);
}

/** Before an organization is deleted: cancel its setup and stop every module copy using its data. */
export async function stopOrganization(id: string): Promise<void> {
	// Loading it creates its tables in every open database.
	await import("#/lib/ai/setup-agent/store.server");
	runInOrganization(id, () =>
		sqlite.exec(
			"UPDATE setup_runs SET status = 'cancelled' WHERE status IN ('running', 'paused')",
		),
	);
	retireOrganization(id);
}

/** After its row is gone: end its keys and close its files, which stay on disk. */
export async function closeDeletedOrganization(id: string): Promise<void> {
	controlSqlite
		.prepare(
			"DELETE FROM apikey WHERE json_valid(metadata) AND json_extract(metadata, '$.organizationId') = ?",
		)
		.run(id);
	const { closePrimary } = await import("#/lib/kb/akb/runtime.server");
	await runInOrganization(id, closePrimary);
	closeOrganization(id);
}

/**
 * An organization's own role only says what its holder may do with the hub. People, invitations and
 * roles stay with its owners and admins: whoever could change those could make themselves one.
 */
export function customRoleRefusal(permission: unknown): string | undefined {
	const { hub, ...rest } = (permission ?? {}) as Record<string, unknown>;
	return Array.isArray(hub) &&
		hub.includes("view") &&
		hub.every((action) => action === "view" || action === "manage") &&
		!Object.keys(rest).length
		? undefined
		: "A role can let people view the hub, or view and manage it.";
}

/** What the Organization page shows this person. */
export function organizationSnapshot(
	user: Account & { email: string },
	active: OrganizationAccess | undefined,
): OrganizationSnapshot {
	const received = controlSqlite
		.prepare<
			[string, string, string],
			OrganizationSnapshot["received"][number]
		>(
			`SELECT i.id, i.email, i.role, i.expiresAt, o.name AS organization
			FROM invitation i JOIN organization o ON o.id = i.organizationId
			WHERE lower(i.email) = lower(?) AND i.status = 'pending' AND i.expiresAt > ?
				AND NOT EXISTS (SELECT 1 FROM member m WHERE m.organizationId = i.organizationId AND m.userId = ?)`,
		)
		.all(user.email, new Date().toISOString(), user.id);
	return {
		canCreate: isServerAdmin(user),
		organizations: memberships(user.id).flatMap(({ id, name }) => {
			const access = organizationAccess(user, id);
			return access
				? [{ ...access, name, home: id === HOME_ORGANIZATION }]
				: [];
		}),
		received,
		...(active && { active: activeSnapshot(active) }),
	};
}

function activeSnapshot({
	id,
	role,
}: OrganizationAccess): OrganizationSnapshot["active"] {
	const held = roleNames(role);
	const isOwner = held.includes("owner");
	const canManagePeople = isOwner || held.includes("admin");
	const all = <T>(sql: string, ...values: string[]) =>
		controlSqlite.prepare<string[], T>(sql).all(...values);
	return {
		id,
		canManagePeople,
		isOwner,
		members: all<
			Omit<OrganizationMember, "serverAdmin"> & { serverRole: string | null }
		>(
			`SELECT m.id, m.userId, u.name, u.email, m.role, u.role AS serverRole
			FROM member m JOIN "user" u ON u.id = m.userId
			WHERE m.organizationId = ? ORDER BY m.createdAt, m.id`,
			id,
		).map(({ serverRole, ...member }) => ({
			...member,
			serverAdmin: isServerAdmin({ role: serverRole }),
		})),
		// An invitation's id opens it, so only those who can send one see it.
		invitations: canManagePeople
			? all<OrganizationInvitation>(
					"SELECT id, email, role, expiresAt FROM invitation WHERE organizationId = ? AND status = 'pending' AND expiresAt > ? ORDER BY expiresAt",
					id,
					new Date().toISOString(),
				).filter(
					(invitation) =>
						isOwner || !roleNames(invitation.role).includes("owner"),
				)
			: [],
		teams: all<{ id: string; name: string }>(
			"SELECT id, name FROM team WHERE organizationId = ? ORDER BY name, id",
			id,
		).map((team) => ({
			...team,
			userIds: all<{ userId: string }>(
				"SELECT userId FROM teamMember WHERE teamId = ? ORDER BY createdAt",
				team.id,
			).map(({ userId }) => userId),
		})),
		roles: all<{ id: string; role: string }>(
			"SELECT id, role FROM organizationRole WHERE organizationId = ? ORDER BY role",
			id,
		).map((custom) => ({
			id: custom.id,
			name: custom.role,
			canManage: grants(custom.role, id, "manage"),
		})),
	};
}
