import { RefreshCw } from "lucide-react";
import {
	type FormEvent,
	type ReactElement,
	useCallback,
	useEffect,
	useId,
	useState,
} from "react";
import { authClient } from "#/lib/auth-client";
import { useOnlineStatus } from "#/lib/offline-status";
import {
	builtInRoles,
	type OrganizationMember,
	type OrganizationSnapshot,
	roleNames,
} from "#/lib/organization-access";
import {
	assertSameOrganization,
	OrganizationChangedError,
	sessionRequest,
} from "#/lib/owner-request";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Active = NonNullable<OrganizationSnapshot["active"]>;
type Result = { error: { message?: string } | null };
/** Run one change, load the page's data again and say what happened. */
type Change = (
	work: () => Promise<Result>,
	done: string,
	confirm?: string,
) => Promise<boolean>;
type SectionProps = { active: Active; busy: boolean; change: Change };

const api = authClient.organization;
const roleLabels: Record<string, string> = {
	owner: "Owner",
	admin: "Admin",
	member: "Member",
};
const roleLabel = (role: string) =>
	roleNames(role)
		.map((name) => roleLabels[name] ?? name)
		.join(", ");
const selectClass =
	"h-11 w-full min-w-0 rounded-md border bg-background px-2 text-sm";
const listClass = "divide-y rounded-lg border";
const rowClass = "flex flex-wrap items-center gap-2 p-3";
const formClass =
	"grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-end";

/** Better Auth wants a unique short name. It is shown nowhere. */
const slugFor = (name: string) =>
	`${
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "organization"
	}-${Date.now().toString(36)}`;

/** The organizations of the signed-in person, and the people, teams and roles of the open one. */
export function OrganizationSettings({
	heading: Heading = "h2",
}: {
	heading?: "h1" | "h2";
}): ReactElement {
	const { refetch } = authClient.useSession();
	const [data, setData] = useState<OrganizationSnapshot>();
	const [working, setWorking] = useState(false);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const online = useOnlineStatus();
	const busy = working || !online;
	const active = data?.active;
	const open = data?.organizations.find(({ id }) => id === active?.id);

	const load = useCallback(async () => {
		try {
			const next =
				await sessionRequest<OrganizationSnapshot>("/api/organization");
			assertSameOrganization(next.active?.id);
			setData(next);
			return true;
		} catch (error) {
			// The page opens again in the other organization.
			if (error instanceof OrganizationChangedError) return false;
			setError("Could not load your organizations. Try again.");
			return false;
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	const change: Change = async (work, done, confirm) => {
		if (busy || (confirm && !window.confirm(confirm))) return false;
		setWorking(true);
		setNotice("");
		setError("");
		try {
			const result = await work();
			if (result.error) {
				setError(result.error.message || "The change was refused.");
				return false;
			}
			setNotice(done);
			// The session names the open organization. If that changed, the hub opens again.
			await refetch();
			await load();
			return true;
		} catch {
			setError("Could not reach the hub. Try again.");
			return false;
		} finally {
			setWorking(false);
		}
	};

	return (
		<section
			className="hub-card auth-settings-section"
			aria-labelledby="organizations-title"
			aria-busy={working}
		>
			<header>
				<div>
					<Heading id="organizations-title" className="hub-heading">
						Organizations
					</Heading>
					<p className="hub-caption">
						Each organization has its own devices, services, knowledge,
						connections, keys and history. Nothing is shared between them.
					</p>
				</div>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={() => {
						setError("");
						void load();
					}}
				>
					<RefreshCw aria-hidden className="size-4" /> Refresh
				</Button>
			</header>
			<OfflineReadOnlyNotice message="Organization changes are disabled while offline." />
			<output aria-live="polite" className="block min-h-5 text-sm">
				{notice}
			</output>
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
			{!data && !error && <p className="hub-caption">Loading organizations…</p>}
			{data && data.received.length > 0 && (
				<section
					aria-labelledby="received-invitations"
					className="grid min-w-0 gap-2"
				>
					<h3 id="received-invitations" className="font-medium">
						Invitations for you
					</h3>
					<ul className={listClass}>
						{data.received.map(({ id, organization, role }) => (
							<li key={id} className={rowClass}>
								<p className="min-w-0 flex-1">
									<span className="block break-words font-medium">
										{organization}
									</span>
									<span className="hub-caption block">
										You would join as {roleLabel(role)}.
									</span>
								</p>
								<Button
									type="button"
									disabled={busy}
									aria-label={`Accept the invitation to ${organization}`}
									onClick={() =>
										void change(
											() => api.acceptInvitation({ invitationId: id }),
											`You joined ${organization}. Opening it.`,
										)
									}
								>
									Accept
								</Button>
								<Button
									type="button"
									variant="outline"
									disabled={busy}
									aria-label={`Decline the invitation to ${organization}`}
									onClick={() =>
										void change(
											() => api.rejectInvitation({ invitationId: id }),
											`Declined the invitation to ${organization}.`,
										)
									}
								>
									Decline
								</Button>
							</li>
						))}
					</ul>
				</section>
			)}
			{data && !data.organizations.length && (
				<p className="text-sm">
					You are not in an organization. Ask an organization’s owner to invite
					the email address of this account.
				</p>
			)}
			{data && data.organizations.length > 0 && !active && (
				<p className="text-sm">
					The organization you had open is no longer open to you. Open another
					to continue.
				</p>
			)}
			{data && data.organizations.length > 0 && (
				<ul className={listClass} aria-label="Your organizations">
					{data.organizations.map(({ id, name, role, home }) => (
						<li
							key={id}
							className={rowClass}
							aria-current={id === active?.id ? "true" : undefined}
						>
							<p className="min-w-0 flex-1">
								<span className="block break-words font-medium">
									{name}
									{id === active?.id ? " · open" : ""}
								</span>
								<span className="hub-caption block break-words">
									{roleLabel(role)}
								</span>
							</p>
							{id !== active?.id && (
								<Button
									type="button"
									variant="outline"
									disabled={busy}
									aria-label={`Open ${name}`}
									onClick={() =>
										void change(
											() => api.setActive({ organizationId: id }),
											`Opening ${name}.`,
										)
									}
								>
									Open
								</Button>
							)}
							{/* Server administrators always own the home organization. */}
							{!(home && data.canCreate) && (
								<Button
									type="button"
									variant="ghost"
									disabled={busy}
									aria-label={`Leave ${name}`}
									onClick={() =>
										void change(
											() => api.leave({ organizationId: id }),
											`You left ${name}.`,
											`Leave ${name}? You lose access to it until somebody invites you again.`,
										)
									}
								>
									Leave
								</Button>
							)}
						</li>
					))}
				</ul>
			)}
			{active && open && (
				<>
					<Members
						active={active}
						busy={busy}
						change={change}
						home={open.home}
					/>
					{active.canManagePeople && (
						<Invitations active={active} busy={busy} change={change} />
					)}
					<Teams active={active} busy={busy} change={change} />
					<Roles active={active} busy={busy} change={change} />
					{active.canManagePeople && (
						<NameForm
							key={`${open.id}:${open.name}`}
							label="Organization name"
							button="Rename"
							initial={open.name}
							busy={busy}
							onSubmit={(name) =>
								change(
									() => api.update({ organizationId: open.id, data: { name } }),
									`Renamed to ${name}.`,
								)
							}
						/>
					)}
					{active.isOwner && !open.home && (
						<div className="grid min-w-0 gap-2">
							<p className="hub-caption">
								Deleting ends access and agent keys for everybody at once.
								Ancharr no longer shows its records, but their files stay in the
								server’s data folder.
							</p>
							<Button
								type="button"
								variant="destructive"
								className="h-11 justify-self-start"
								disabled={busy}
								onClick={() =>
									void change(
										() => api.delete({ organizationId: open.id }),
										`Deleted ${open.name}.`,
										`Delete ${open.name}? This cannot be undone. Every member loses access, and its agent keys stop working.`,
									)
								}
							>
								Delete {open.name}
							</Button>
						</div>
					)}
				</>
			)}
			{data?.canCreate && (
				<div className="grid min-w-0 gap-2 border-t pt-4">
					<h3 className="font-medium">New organization</h3>
					<p className="hub-caption">
						Only server administrators can make one. Its owners and admins can
						connect this server to addresses on its network, so give those roles
						only to people you trust with that.
					</p>
					<NameForm
						label="Name of the new organization"
						button="Create and open"
						busy={busy}
						onSubmit={(name) =>
							change(
								() => api.create({ name, slug: slugFor(name) }),
								`Created ${name}. Opening it.`,
							)
						}
					/>
				</div>
			)}
		</section>
	);
}

/** One name and one button. */
function NameForm({
	label,
	button,
	initial = "",
	busy,
	onSubmit,
}: {
	label: string;
	button: string;
	initial?: string;
	busy: boolean;
	onSubmit: (name: string) => Promise<boolean>;
}) {
	const id = useId();
	const [name, setName] = useState(initial);
	const next = name.trim();
	return (
		<form
			className={formClass}
			onSubmit={async (event: FormEvent) => {
				event.preventDefault();
				if (next && (await onSubmit(next))) setName(initial && next);
			}}
		>
			<div className="grid min-w-0 gap-1">
				<Label htmlFor={id}>{label}</Label>
				<Input
					id={id}
					className="h-11 w-full min-w-0"
					value={name}
					maxLength={80}
					required
					onChange={(event) => setName(event.target.value)}
				/>
			</div>
			<Button
				className="h-11"
				variant="outline"
				disabled={busy || !next || next === initial}
			>
				{button}
			</Button>
		</form>
	);
}

/** The roles this person may give: only an owner makes another owner. */
function RoleOptions({ active, held }: { active: Active; held?: string }) {
	const names = [
		...builtInRoles.filter((name) => name !== "owner" || active.isOwner),
		...active.roles.map(({ name }) => name),
	];
	return (
		<>
			{held && !names.some((name) => name === held) && (
				<option value={held}>{roleLabel(held)}</option>
			)}
			{names.map((name) => (
				<option key={name} value={name}>
					{roleLabel(name)}
				</option>
			))}
		</>
	);
}

function Members({
	active,
	busy,
	change,
	home,
}: SectionProps & { home: boolean }) {
	const locked = (member: OrganizationMember) =>
		(home && member.serverAdmin) ||
		(!active.isOwner && roleNames(member.role).includes("owner"));
	return (
		<section aria-labelledby="members-title" className="grid min-w-0 gap-2">
			<h3 id="members-title" className="font-medium">
				Members
			</h3>
			<p className="hub-caption">
				Members view the hub. Admins also manage it and its people. Owners can
				also delete the organization.
			</p>
			<ul className={listClass}>
				{active.members.map((member) => (
					<li key={member.id} className={rowClass}>
						<p className="min-w-0 flex-1 basis-40">
							<span className="block break-words font-medium">
								{member.name}
							</span>
							<span className="hub-caption block break-all">
								{member.email}
							</span>
							{home && member.serverAdmin && (
								<span className="hub-caption block">
									Server administrators always own this organization.
								</span>
							)}
						</p>
						{active.canManagePeople && !locked(member) ? (
							<>
								<label className="sr-only" htmlFor={`member-${member.id}`}>
									Role of {member.email}
								</label>
								<select
									id={`member-${member.id}`}
									className={`${selectClass} sm:w-auto`}
									value={member.role}
									disabled={busy}
									onChange={(event) => {
										const role = event.target.value;
										void change(
											() =>
												api.updateMemberRole({
													memberId: member.id,
													role,
													organizationId: active.id,
												}),
											`${member.name} is now ${roleLabel(role)}.`,
										);
									}}
								>
									<RoleOptions active={active} held={member.role} />
								</select>
								<Button
									type="button"
									variant="ghost"
									disabled={busy}
									aria-label={`Remove ${member.email}`}
									onClick={() =>
										void change(
											() =>
												api.removeMember({
													memberIdOrEmail: member.id,
													organizationId: active.id,
												}),
											`Removed ${member.name}.`,
											`Remove ${member.email} from this organization? Their account stays, and the agent keys they made here stop working.`,
										)
									}
								>
									Remove
								</Button>
							</>
						) : (
							<span className="text-sm">{roleLabel(member.role)}</span>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}

function Invitations({ active, busy, change }: SectionProps) {
	const [email, setEmail] = useState("");
	const [role, setRole] = useState("member");
	return (
		<section aria-labelledby="invitations-title" className="grid min-w-0 gap-2">
			<h3 id="invitations-title" className="font-medium">
				Invitations
			</h3>
			<p className="hub-caption">
				The person signs in with this email address and accepts under Account
				within seven days. Without an account, they need one from a server
				administrator first.
			</p>
			<form
				className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end"
				onSubmit={async (event) => {
					event.preventDefault();
					const to = email.trim();
					if (
						to &&
						(await change(
							() =>
								api.inviteMember({
									email: to,
									role,
									organizationId: active.id,
								}),
							`Invited ${to}. Tell them to look under Account.`,
						))
					)
						setEmail("");
				}}
			>
				<div className="grid min-w-0 gap-1">
					<Label htmlFor="invite-email">Email</Label>
					<Input
						id="invite-email"
						type="email"
						autoComplete="off"
						className="h-11 w-full min-w-0"
						value={email}
						required
						onChange={(event) => setEmail(event.target.value)}
					/>
				</div>
				<div className="grid min-w-0 gap-1">
					<Label htmlFor="invite-role">Role</Label>
					<select
						id="invite-role"
						className={selectClass}
						value={role}
						onChange={(event) => setRole(event.target.value)}
					>
						<RoleOptions active={active} />
					</select>
				</div>
				<Button className="h-11" disabled={busy || !email.trim()}>
					Invite
				</Button>
			</form>
			{active.invitations.length > 0 && (
				<ul className={listClass} aria-label="Open invitations">
					{active.invitations.map((invitation) => (
						<li key={invitation.id} className={rowClass}>
							<p className="min-w-0 flex-1">
								<span className="block break-all">{invitation.email}</span>
								<span className="hub-caption block">
									{roleLabel(invitation.role)} · until{" "}
									{new Date(invitation.expiresAt).toLocaleDateString()}
								</span>
							</p>
							<Button
								type="button"
								variant="ghost"
								disabled={busy}
								aria-label={`Cancel the invitation of ${invitation.email}`}
								onClick={() =>
									void change(
										() => api.cancelInvitation({ invitationId: invitation.id }),
										`Cancelled the invitation of ${invitation.email}.`,
									)
								}
							>
								Cancel
							</Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function Teams({ active, busy, change }: SectionProps) {
	const nameOf = (userId: string) =>
		active.members.find((member) => member.userId === userId)?.name ??
		"Former member";
	if (!active.canManagePeople && !active.teams.length) return null;
	return (
		<section aria-labelledby="teams-title" className="grid min-w-0 gap-2">
			<h3 id="teams-title" className="font-medium">
				Teams
			</h3>
			<p className="hub-caption">
				Teams group people. What somebody may do comes from their role.
			</p>
			{active.teams.length > 0 && (
				<ul className={listClass}>
					{active.teams.map((team) => (
						<li key={team.id} className="grid min-w-0 gap-2 p-3">
							<p className="break-words font-medium">{team.name}</p>
							{!team.userIds.length && (
								<p className="hub-caption">Nobody is in this team.</p>
							)}
							{team.userIds.length > 0 && (
								<ul className="flex flex-wrap gap-2">
									{team.userIds.map((userId) => (
										<li
											key={userId}
											className="flex min-w-0 items-center gap-1 text-sm"
										>
											<span className="break-words">{nameOf(userId)}</span>
											{active.canManagePeople && (
												<Button
													type="button"
													variant="ghost"
													size="sm"
													disabled={busy}
													aria-label={`Take ${nameOf(userId)} out of ${team.name}`}
													onClick={() =>
														void change(
															() =>
																api.removeTeamMember({
																	teamId: team.id,
																	userId,
																}),
															`Took ${nameOf(userId)} out of ${team.name}.`,
														)
													}
												>
													Take out
												</Button>
											)}
										</li>
									))}
								</ul>
							)}
							{active.canManagePeople && (
								<>
									<label className="sr-only" htmlFor={`team-${team.id}`}>
										Add a member to {team.name}
									</label>
									<select
										id={`team-${team.id}`}
										className={selectClass}
										value=""
										disabled={busy}
										onChange={(event) => {
											const userId = event.target.value;
											if (userId)
												void change(
													() => api.addTeamMember({ teamId: team.id, userId }),
													`Added ${nameOf(userId)} to ${team.name}.`,
												);
										}}
									>
										<option value="">Add a member…</option>
										{active.members
											.filter(({ userId }) => !team.userIds.includes(userId))
											.map(({ userId, name, email }) => (
												<option key={userId} value={userId}>
													{name} ({email})
												</option>
											))}
									</select>
									<NameForm
										key={team.name}
										label={`Name of ${team.name}`}
										button="Rename team"
										initial={team.name}
										busy={busy}
										onSubmit={(name) =>
											change(
												() =>
													api.updateTeam({ teamId: team.id, data: { name } }),
												`Renamed the team to ${name}.`,
											)
										}
									/>
									<Button
										type="button"
										variant="ghost"
										className="justify-self-start"
										disabled={busy}
										onClick={() =>
											void change(
												() =>
													api.removeTeam({
														teamId: team.id,
														organizationId: active.id,
													}),
												`Deleted the team ${team.name}.`,
												`Delete the team ${team.name}? Its people stay members.`,
											)
										}
									>
										Delete {team.name}
									</Button>
								</>
							)}
						</li>
					))}
				</ul>
			)}
			{active.canManagePeople && (
				<NameForm
					label="Name of the new team"
					button="Add team"
					busy={busy}
					onSubmit={(name) =>
						change(
							() => api.createTeam({ name, organizationId: active.id }),
							`Added the team ${name}.`,
						)
					}
				/>
			)}
		</section>
	);
}

const permissionFor = (canManage: boolean): { hub: ("view" | "manage")[] } => ({
	hub: canManage ? ["view", "manage"] : ["view"],
});

function Roles({ active, busy, change }: SectionProps) {
	const [manage, setManage] = useState(false);
	if (!active.canManagePeople) return null;
	return (
		<section aria-labelledby="roles-title" className="grid min-w-0 gap-2">
			<h3 id="roles-title" className="font-medium">
				Your own roles
			</h3>
			<p className="hub-caption">
				A role of your own can view the hub, or view and manage it. Only owners
				and admins manage people.
			</p>
			{active.roles.length > 0 && (
				<ul className={listClass}>
					{active.roles.map(({ id, name, canManage }) => (
						<li key={id} className={rowClass}>
							<span className="min-w-0 flex-1 break-words">{name}</span>
							<label className="sr-only" htmlFor={`role-${id}`}>
								What {name} may do
							</label>
							<select
								id={`role-${id}`}
								className={`${selectClass} sm:w-auto`}
								value={canManage ? "manage" : "view"}
								disabled={busy}
								onChange={(event) => {
									const permission = permissionFor(
										event.target.value === "manage",
									);
									void change(
										() =>
											api.updateRole({
												roleId: id,
												organizationId: active.id,
												data: { permission },
											}),
										`Changed what ${name} may do.`,
									);
								}}
							>
								<option value="view">View the hub</option>
								<option value="manage">View and manage the hub</option>
							</select>
							<Button
								type="button"
								variant="ghost"
								disabled={busy}
								aria-label={`Delete the role ${name}`}
								onClick={() =>
									void change(
										() =>
											api.deleteRole({
												roleId: id,
												organizationId: active.id,
											}),
										`Deleted the role ${name}.`,
										`Delete the role ${name}? Give its people another role first.`,
									)
								}
							>
								Delete
							</Button>
						</li>
					))}
				</ul>
			)}
			<label className="flex min-h-11 items-center gap-2 text-sm">
				<input
					type="checkbox"
					className="size-5"
					checked={manage}
					onChange={(event) => setManage(event.target.checked)}
				/>
				The new role may also manage the hub
			</label>
			<NameForm
				label="Name of the new role"
				button="Add role"
				busy={busy}
				onSubmit={(role) =>
					change(
						() =>
							api.createRole({
								role,
								permission: permissionFor(manage),
								organizationId: active.id,
							}),
						`Added the role ${role}.`,
					)
				}
			/>
		</section>
	);
}
