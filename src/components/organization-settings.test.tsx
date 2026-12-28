import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	managesHub,
	type OrganizationSnapshot,
	runsServer,
} from "#/lib/organization-access";
import {
	clearExpectedOrganization,
	setExpectedOrganization,
} from "#/lib/owner-request";
import { OrganizationSettings } from "./organization-settings";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { api, refetch } = vi.hoisted(() => {
	const fine = () => vi.fn(async (_: object) => ({ error: null }));
	return {
		refetch: vi.fn(async () => undefined),
		api: {
			create: fine(),
			update: fine(),
			delete: fine(),
			setActive: fine(),
			leave: fine(),
			inviteMember: fine(),
			cancelInvitation: fine(),
			acceptInvitation: fine(),
			rejectInvitation: fine(),
			removeMember: fine(),
			updateMemberRole: fine(),
			createTeam: fine(),
			updateTeam: fine(),
			removeTeam: fine(),
			addTeamMember: fine(),
			removeTeamMember: fine(),
			createRole: fine(),
			updateRole: fine(),
			deleteRole: fine(),
		},
	};
});
vi.mock("#/lib/auth-client", () => ({
	authClient: { organization: api, useSession: () => ({ refetch }) },
}));

const cabin = {
	id: "cabin",
	name: "Cabin",
	role: "owner",
	canManage: true,
	home: false,
};
const member = {
	id: "m-mia",
	userId: "u-mia",
	name: "Mia",
	email: "mia@example.test",
	role: "member",
	serverAdmin: false,
};
const full: OrganizationSnapshot = {
	canCreate: true,
	organizations: [
		cabin,
		{ id: "home", name: "Home", role: "member", canManage: false, home: true },
	],
	received: [
		{
			id: "i-boat",
			email: "ada@example.test",
			role: "member",
			expiresAt: "2030-01-01T00:00:00.000Z",
			organization: "Boat",
		},
	],
	active: {
		id: "cabin",
		canManagePeople: true,
		isOwner: true,
		members: [
			{
				...member,
				id: "m-ada",
				userId: "u-ada",
				name: "Ada",
				email: "ada@example.test",
				role: "owner",
			},
			member,
		],
		invitations: [
			{
				id: "i-cam",
				email: "cam@example.test",
				role: "caretaker",
				expiresAt: "2030-01-01T00:00:00.000Z",
			},
		],
		teams: [{ id: "t-guides", name: "Guides", userIds: ["u-ada"] }],
		roles: [{ id: "r-care", name: "caretaker", canManage: false }],
	},
};

const confirm = vi.fn(() => true);
let tree: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("window", { confirm });
	vi.stubGlobal("navigator", { onLine: true });
});
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	confirm.mockReturnValue(true);
});

async function show(snapshot: OrganizationSnapshot) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(snapshot)),
	);
	await act(async () => {
		tree = create(<OrganizationSettings />);
	});
	if (!tree) throw new Error("Not mounted");
	const { root } = tree;
	const text = () => JSON.stringify(tree?.toJSON());
	const button = (name: string) => {
		const found = root
			.findAllByType("button")
			.find(
				({ props }) =>
					(props["aria-label"] ?? [props.children].flat().join("")) === name,
			);
		if (!found) throw new Error(`Missing button: ${name}`);
		return found;
	};
	const press = (name: string) =>
		act(async () => {
			await button(name).props.onClick();
		});
	const choose = (id: string, value: string) =>
		act(async () => {
			await root
				.findByProps({ id, disabled: false })
				.props.onChange({ target: { value } });
		});
	/** Type into the form that has this button and send it. */
	const submit = async (name: string, value: string) => {
		const form = () => {
			const found = root
				.findAllByType("form")
				.find((item) =>
					item
						.findAllByType("button")
						.some(({ props }) => props.children === name),
				);
			if (!found) throw new Error(`Missing form: ${name}`);
			return found;
		};
		await act(async () =>
			form().findByType("input").props.onChange({ target: { value } }),
		);
		await act(async () => form().props.onSubmit({ preventDefault() {} }));
	};
	return { root, text, button, press, choose, submit };
}

it("offers every change to an owner and sends it for the open organization", async () => {
	const page = await show(full);
	const organizationId = "cabin";
	await page.press("Open Home");
	expect(api.setActive).toHaveBeenCalledWith({ organizationId: "home" });
	// The session is asked again, so that the hub sees which organization is open.
	expect(refetch).toHaveBeenCalledOnce();
	await page.press("Accept the invitation to Boat");
	expect(api.acceptInvitation).toHaveBeenCalledWith({ invitationId: "i-boat" });
	await page.press("Decline the invitation to Boat");
	expect(api.rejectInvitation).toHaveBeenCalledWith({ invitationId: "i-boat" });
	await page.submit("Rename", "Lake cabin");
	expect(api.update).toHaveBeenCalledWith({
		organizationId,
		data: { name: "Lake cabin" },
	});
	await page.submit("Create and open", "Boat house");
	expect(api.create).toHaveBeenCalledWith({
		name: "Boat house",
		slug: expect.stringMatching(/^boat-house-[a-z0-9]+$/),
	});

	await page.choose("member-m-mia", "caretaker");
	expect(api.updateMemberRole).toHaveBeenCalledWith({
		memberId: "m-mia",
		role: "caretaker",
		organizationId,
	});
	await page.press("Remove mia@example.test");
	expect(api.removeMember).toHaveBeenCalledWith({
		memberIdOrEmail: "m-mia",
		organizationId,
	});
	await page.submit("Invite", "new@example.test");
	expect(api.inviteMember).toHaveBeenCalledWith({
		email: "new@example.test",
		role: "member",
		organizationId,
	});
	await page.press("Cancel the invitation of cam@example.test");
	expect(api.cancelInvitation).toHaveBeenCalledWith({ invitationId: "i-cam" });

	await page.submit("Add team", "Cooks");
	expect(api.createTeam).toHaveBeenCalledWith({
		name: "Cooks",
		organizationId,
	});
	await page.submit("Rename team", "Hosts");
	expect(api.updateTeam).toHaveBeenCalledWith({
		teamId: "t-guides",
		data: { name: "Hosts" },
	});
	await page.choose("team-t-guides", "u-mia");
	expect(api.addTeamMember).toHaveBeenCalledWith({
		teamId: "t-guides",
		userId: "u-mia",
	});
	await page.press("Take Ada out of Guides");
	expect(api.removeTeamMember).toHaveBeenCalledWith({
		teamId: "t-guides",
		userId: "u-ada",
	});
	await page.press("Delete Guides");
	expect(api.removeTeam).toHaveBeenCalledWith({
		teamId: "t-guides",
		organizationId,
	});

	await page.submit("Add role", "guest");
	expect(api.createRole).toHaveBeenCalledWith({
		role: "guest",
		permission: { hub: ["view"] },
		organizationId,
	});
	await page.choose("role-r-care", "manage");
	expect(api.updateRole).toHaveBeenCalledWith({
		roleId: "r-care",
		organizationId,
		data: { permission: { hub: ["view", "manage"] } },
	});
	await page.press("Delete the role caretaker");
	expect(api.deleteRole).toHaveBeenCalledWith({
		roleId: "r-care",
		organizationId,
	});
	await page.press("Leave Cabin");
	expect(api.leave).toHaveBeenCalledWith({ organizationId });
	await page.press("Delete Cabin");
	expect(api.delete).toHaveBeenCalledWith({ organizationId });
});

it("changes nothing without the confirmation, and shows why the hub refused", async () => {
	const page = await show(full);
	confirm.mockReturnValue(false);
	for (const name of ["Delete Cabin", "Leave Cabin", "Remove mia@example.test"])
		await page.press(name);
	expect(api.delete).not.toHaveBeenCalled();
	expect(api.leave).not.toHaveBeenCalled();
	expect(api.removeMember).not.toHaveBeenCalled();
	api.setActive.mockResolvedValueOnce({
		error: { message: "Synthetic refusal" },
	} as never);
	await page.press("Open Home");
	expect(page.text()).toContain("Synthetic refusal");
	expect(refetch).not.toHaveBeenCalled();
});

it("shows a member who is there and nothing to change", async () => {
	const page = await show({
		...full,
		canCreate: false,
		received: [],
		active: {
			id: "cabin",
			canManagePeople: false,
			isOwner: false,
			members: [member],
			invitations: [],
			teams: full.active?.teams ?? [],
			roles: full.active?.roles ?? [],
		},
	});
	expect(page.text()).toContain("mia@example.test");
	expect(page.text()).toContain("Guides");
	expect(page.root.findAllByType("form")).toHaveLength(0);
	expect(page.root.findAllByType("select")).toHaveLength(0);
	for (const name of ["Delete Cabin", "Remove mia@example.test"])
		expect(() => page.button(name)).toThrow();
});

it("keeps server administrators and the home organization out of reach", async () => {
	const page = await show({
		...full,
		organizations: [{ ...cabin, id: "cabin", home: true }],
		active: {
			id: "cabin",
			canManagePeople: true,
			isOwner: true,
			members: [{ ...member, role: "owner", serverAdmin: true }],
			invitations: [],
			teams: [],
			roles: [],
		},
	});
	expect(() => page.button("Delete Cabin")).toThrow();
	expect(() => page.button("Leave Cabin")).toThrow();
	expect(() => page.button("Remove mia@example.test")).toThrow();
});

it("tells hub managers from server administrators, and gives nobody rights without an organization", () => {
	const user = { role: "admin" };
	const organization = { canManage: false };
	expect(managesHub({ user })).toBe(true);
	expect(managesHub({ user: { role: "user" } })).toBe(false);
	expect(
		managesHub({ user, access: { canManageUsers: true, organization } }),
	).toBe(false);
	expect(
		managesHub({ user, access: { canManageUsers: true, organization: null } }),
	).toBe(false);
	const manager = {
		user: { role: "user" },
		access: { canManageUsers: false, organization: { canManage: true } },
	};
	expect(managesHub(manager)).toBe(true);
	expect(runsServer(manager)).toBe(false);
	expect(managesHub(null)).toBe(false);
});

it("never shows the people of an organization another tab opened, so nothing here can change them", async () => {
	const dispatchEvent = vi.fn();
	vi.stubGlobal("window", { confirm, dispatchEvent });
	setExpectedOrganization("cabin");
	try {
		const page = await show(full);
		expect(page.text()).toContain("mia@example.test");
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					...full,
					active: {
						...full.active,
						id: "home",
						members: [{ ...member, email: "home-person@example.test" }],
					},
				}),
			),
		);
		const refresh = page.root
			.findAllByType("button")
			.find(({ props }) => [props.children].flat().includes(" Refresh"));
		await act(async () => refresh?.props.onClick());
		expect(fetch).toHaveBeenCalledOnce();
		expect(page.text()).toContain("mia@example.test");
		expect(page.text()).not.toContain("home-person@example.test");
		expect(page.text()).not.toContain("Could not load");
		// The hub hears of it, reads the session again and opens the other organization.
		expect(dispatchEvent).toHaveBeenCalledOnce();
	} finally {
		clearExpectedOrganization();
	}
});
