import { createAccessControl } from "better-auth/plugins/access";
import {
	adminAc,
	defaultStatements,
	memberAc,
	ownerAc,
} from "better-auth/plugins/organization/access";

/**
 * What a member may do with their organization's hub: view reads the inventory and briefing, manage
 * changes anything in it. The server and the browser use the same definitions.
 */
export const hubPermissions = ["view", "manage"] as const;

export const organizationAc = createAccessControl({
	...defaultStatements,
	hub: hubPermissions,
});

export const organizationRoles = {
	owner: organizationAc.newRole({
		...ownerAc.statements,
		hub: ["view", "manage"],
	}),
	admin: organizationAc.newRole({
		...adminAc.statements,
		hub: ["view", "manage"],
	}),
	member: organizationAc.newRole({ ...memberAc.statements, hub: ["view"] }),
};

/** Roles every organization has. An organization can add its own beside them. */
export const builtInRoles = ["owner", "admin", "member"] as const;

export const roleNames = (role: string): string[] =>
	role
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);

/** An organization as the signed-in person sees it. */
export interface OrganizationAccess {
	id: string;
	name: string;
	/** Comma-separated, as Better Auth stores it. */
	role: string;
	canManage: boolean;
}

export interface OrganizationMember {
	id: string;
	userId: string;
	name: string;
	email: string;
	role: string;
	/** A server administrator, who always owns the home organization. */
	serverAdmin: boolean;
}

export interface OrganizationInvitation {
	id: string;
	email: string;
	role: string;
	expiresAt: string;
}

/** Everything the Organization page shows. */
export interface OrganizationSnapshot {
	canCreate: boolean;
	organizations: (OrganizationAccess & { home: boolean })[];
	/** Invitations waiting for this person's answer. */
	received: (OrganizationInvitation & { organization: string })[];
	active?: {
		id: string;
		/** Whether this person may change members, invitations, teams and roles. */
		canManagePeople: boolean;
		isOwner: boolean;
		members: OrganizationMember[];
		invitations: OrganizationInvitation[];
		teams: { id: string; name: string; userIds: string[] }[];
		roles: { id: string; name: string; canManage: boolean }[];
	};
}

/** On an answer with private records: the organization they are from. */
export const ANSWERED_ORGANIZATION_HEADER = "X-Ancharr-Organization";

/** The parts of the browser's session that say what its person may do. */
interface SessionRights {
	user: { role?: string | null; isAnonymous?: boolean | null };
	access?: {
		canManageUsers: boolean;
		organization?: { canManage: boolean } | null;
	};
}

/** Whether this session runs the server: accounts, sign-in settings and new organizations. */
export const runsServer = (
	session: SessionRights | null | undefined,
): boolean =>
	session?.access?.canManageUsers ??
	roleNames(session?.user.role ?? "").includes("admin");

/** Whether this session may change the hub of the organization it works in. */
export function managesHub(session: SessionRights | null | undefined): boolean {
	const organization = session?.access?.organization;
	return organization === undefined
		? runsServer(session)
		: (organization?.canManage ?? false);
}
