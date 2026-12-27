import { Ban, RefreshCw, ShieldCheck, UserPlus } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { authClient } from "#/lib/auth-client";
import { useAuthMethods } from "#/lib/auth-methods";
import { useOnlineStatus } from "#/lib/offline-status";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Role = "admin" | "user";
type Member = {
	id: string;
	name: string;
	email: string;
	role?: string | null;
	banned?: boolean | null;
};
type AdminSession = {
	id: string;
	token: string;
	expiresAt: string | Date;
	userAgent?: string | null;
};
type Pending = { id: string; kind: "ban" | "revoke" };

const roleLabels: Record<Role, string> = {
	admin: "Admin · manages settings, approvals and changes",
	user: "Member · read-only inventory",
};
const isAdmin = (member: Member) =>
	(member.role ?? "").split(",").some((role) => role.trim() === "admin");

/** Admin-only user management: add people, pick their role, disable access. Never removes the last active admin. */
export function UserAdmin() {
	const methods = useAuthMethods();
	const { data: session } = authClient.useSession();
	const [users, setUsers] = useState<Member[]>([]);
	const online = useOnlineStatus();
	const [busyState, setBusy] = useState(false);
	const busy = busyState || !online;
	const [notice, setNotice] = useState("");
	const [pending, setPending] = useState<Pending>();
	const [draft, setDraft] = useState({
		name: "",
		email: "",
		username: "",
		password: "",
		role: "user" as Role,
	});
	const [managedId, setManagedId] = useState<string>();
	const [managedName, setManagedName] = useState("");
	const [temporaryPassword, setTemporaryPassword] = useState("");
	const [userSessions, setUserSessions] = useState<AdminSession[]>();
	const managed = users.find((user) => user.id === managedId);

	const run = useCallback(
		async (
			work: () => Promise<{ error: { message?: string } | null }>,
			done: string,
		) => {
			if (!online) return false;
			setBusy(true);
			setNotice("");
			try {
				const { error } = await work();
				if (error) {
					setNotice(error.message || "The change was refused.");
					return false;
				}
				const list = await authClient.admin.listUsers({
					query: { limit: 200, sortBy: "createdAt" },
				});
				if (list.data) setUsers(list.data.users as Member[]);
				if (done) setNotice(done);
				return true;
			} catch {
				setNotice("Could not reach the hub. Try again.");
				return false;
			} finally {
				setBusy(false);
				setPending(undefined);
			}
		},
		[online],
	);
	const load = useCallback(() => run(async () => ({ error: null }), ""), [run]);
	useEffect(() => {
		void load();
	}, [load]);

	const activeAdmins = users.filter((user) => isAdmin(user) && !user.banned);
	const isLastAdmin = (user: Member) =>
		isAdmin(user) && !user.banned && activeAdmins.length <= 1;

	async function add(event: FormEvent) {
		event.preventDefault();
		if (busy) return;
		const { username: login, ...person } = draft;
		const ok = await run(
			() =>
				authClient.admin.createUser({
					...person,
					data:
						methods.username && login.trim()
							? { username: login.trim() }
							: undefined,
				}),
			`Added ${draft.email}. Share the password privately; they can change it after signing in.`,
		);
		if (ok)
			setDraft({
				name: "",
				email: "",
				username: "",
				password: "",
				role: "user",
			});
	}

	function manage(user: Member) {
		setManagedId(user.id);
		setManagedName(user.name);
		setTemporaryPassword("");
		setUserSessions(undefined);
		setPending(undefined);
		setNotice("");
	}

	async function inspectSessions() {
		if (!managed || busy) return;
		setBusy(true);
		setNotice("");
		try {
			const result = await authClient.admin.listUserSessions({
				userId: managed.id,
			});
			if (result.error)
				setNotice(result.error.message || "Could not load sessions.");
			else setUserSessions((result.data?.sessions ?? []) as AdminSession[]);
		} catch {
			setNotice("Could not reach the hub. Try again.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<section aria-labelledby="user-admin-title" className="min-w-0 space-y-6">
			<header className="flex items-center justify-between gap-3">
				<h2 id="user-admin-title" className="text-lg font-semibold">
					People
				</h2>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => void load()}
					disabled={busy}
				>
					<RefreshCw aria-hidden className="size-4" /> Refresh
				</Button>
			</header>

			<OfflineReadOnlyNotice message="User administration changes are disabled while offline." />

			<output aria-live="polite" className="block min-h-5 text-sm">
				{notice}
			</output>

			<ul className="divide-y rounded-lg border">
				{users.map((user) => {
					const self = user.id === session?.user.id;
					const locked = isLastAdmin(user);
					return (
						<li
							key={user.id}
							className="flex flex-col gap-3 p-3 sm:flex-row sm:flex-wrap sm:items-center"
						>
							<div className="min-w-0 sm:flex-1">
								<p className="break-words font-medium">
									{user.name}
									{self ? " (you)" : ""}
								</p>
								<p className="break-all text-sm text-muted-foreground">
									{user.email}
									{user.banned ? " · access disabled" : ""}
								</p>
								{locked || self ? (
									<p className="text-xs text-muted-foreground">
										{locked
											? "Only active admin. Add another admin before changing this role or access."
											: "You cannot disable your own account."}
									</p>
								) : null}
							</div>
							<div className="flex flex-wrap items-center gap-2">
								<label className="sr-only" htmlFor={`role-${user.id}`}>
									Role for {user.email}
								</label>
								<select
									id={`role-${user.id}`}
									className="h-11 rounded-md border bg-background px-2 text-sm"
									value={isAdmin(user) ? "admin" : "user"}
									disabled={busy || locked}
									onChange={(event) =>
										void run(
											() =>
												authClient.admin.setRole({
													userId: user.id,
													role: event.target.value as Role,
												}),
											`Updated the role for ${user.email}.`,
										)
									}
								>
									<option value="admin">Admin</option>
									<option value="user">Member</option>
								</select>
								{pending?.id === user.id ? (
									<span className="flex flex-wrap items-center gap-2">
										<Button
											type="button"
											size="sm"
											variant="destructive"
											disabled={busy}
											onClick={() =>
												void run(
													() =>
														pending.kind === "ban"
															? authClient.admin.banUser({ userId: user.id })
															: authClient.admin.revokeUserSessions({
																	userId: user.id,
																}),
													pending.kind === "ban"
														? `Disabled ${user.email} and signed them out.`
														: `Signed ${user.email} out everywhere.`,
												)
											}
										>
											Confirm {pending.kind === "ban" ? "disable" : "sign-out"}
										</Button>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											onClick={() => setPending(undefined)}
										>
											Cancel
										</Button>
									</span>
								) : (
									<span className="flex flex-wrap items-center gap-2">
										<Button
											type="button"
											size="sm"
											variant="ghost"
											disabled={busy}
											onClick={() => manage(user)}
										>
											Manage
										</Button>
										<Button
											type="button"
											size="sm"
											variant="outline"
											disabled={busy}
											onClick={() =>
												setPending({ id: user.id, kind: "revoke" })
											}
										>
											Sign out
										</Button>
										{user.banned ? (
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() =>
													void run(
														() =>
															authClient.admin.unbanUser({ userId: user.id }),
														`Restored access for ${user.email}.`,
													)
												}
											>
												<ShieldCheck aria-hidden className="size-4" /> Restore
											</Button>
										) : (
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={busy || self || locked}
												onClick={() => setPending({ id: user.id, kind: "ban" })}
											>
												<Ban aria-hidden className="size-4" /> Disable
											</Button>
										)}
									</span>
								)}
							</div>
						</li>
					);
				})}
			</ul>

			{managed && (
				<section
					aria-labelledby="manage-user-title"
					className="grid min-w-0 grid-cols-1 gap-4 rounded-lg border p-4"
				>
					<header className="flex items-center justify-between gap-3">
						<div className="min-w-0">
							<h3 id="manage-user-title" className="font-medium">
								Manage {managed.name}
							</h3>
							<p className="break-all text-sm text-muted-foreground">
								{managed.email}
							</p>
						</div>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => setManagedId(undefined)}
						>
							Close
						</Button>
					</header>
					<form
						className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
						onSubmit={async (event) => {
							event.preventDefault();
							if (busy || !managedName.trim()) return;
							await run(
								() =>
									authClient.admin.updateUser({
										userId: managed.id,
										data: { name: managedName.trim() },
									}),
								`Updated ${managed.email}.`,
							);
						}}
					>
						<div className="grid min-w-0 gap-1">
							<Label htmlFor="managed-user-name">Display name</Label>
							<Input
								id="managed-user-name"
								className="w-full min-w-0"
								value={managedName}
								maxLength={100}
								required
								onChange={(event) => setManagedName(event.target.value)}
							/>
						</div>
						<Button disabled={busy || !managedName.trim()}>Save profile</Button>
					</form>
					<form
						className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
						onSubmit={async (event) => {
							event.preventDefault();
							if (busy || temporaryPassword.length < 12) return;
							if (
								!window.confirm(
									`Reset ${managed.email}'s password and sign out all of their sessions?`,
								)
							)
								return;
							const ok = await run(
								() =>
									authClient.admin.setUserPassword({
										userId: managed.id,
										newPassword: temporaryPassword,
									}),
								`Reset the password for ${managed.email} and signed them out everywhere.`,
							);
							if (ok) {
								setTemporaryPassword("");
								setUserSessions([]);
							}
						}}
					>
						<div className="grid min-w-0 gap-1">
							<Label htmlFor="managed-user-password">Temporary password</Label>
							<Input
								id="managed-user-password"
								className="w-full min-w-0"
								type="password"
								autoComplete="new-password"
								minLength={12}
								maxLength={128}
								required
								value={temporaryPassword}
								onChange={(event) => setTemporaryPassword(event.target.value)}
							/>
							<p className="text-xs text-muted-foreground">
								12 to 128 characters. Resetting signs out every session.
							</p>
						</div>
						<Button
							variant="outline"
							disabled={busy || temporaryPassword.length < 12}
						>
							Reset password
						</Button>
					</form>
					<div className="grid gap-2">
						<div className="flex items-center justify-between gap-3">
							<h4 className="text-sm font-medium">Active sessions</h4>
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={busy}
								onClick={() => void inspectSessions()}
							>
								Inspect sessions
							</Button>
						</div>
						{userSessions && (
							<ul className="divide-y rounded-md border">
								{userSessions.map((item) => (
									<li
										key={item.id}
										className="flex flex-wrap items-center gap-2 p-3 text-sm"
									>
										<span className="min-w-0 flex-1 break-words">
											{item.userAgent || "Unknown browser"}
											<small className="block text-muted-foreground">
												Expires {new Date(item.expiresAt).toLocaleString()}
											</small>
										</span>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											disabled={busy}
											onClick={async () => {
												if (!window.confirm("Sign out this session?")) return;
												const ok = await run(
													() =>
														authClient.admin.revokeUserSession({
															sessionToken: item.token,
														}),
													"Session signed out.",
												);
												if (ok) await inspectSessions();
											}}
										>
											Sign out
										</Button>
									</li>
								))}
								{!userSessions.length && (
									<li className="p-3 text-sm text-muted-foreground">
										No active sessions.
									</li>
								)}
							</ul>
						)}
					</div>
					<div className="flex flex-wrap gap-2 border-t pt-4">
						{methods.impersonation &&
							managed.id !== session?.user.id &&
							!isAdmin(managed) && (
								<Button
									type="button"
									variant="outline"
									disabled={busy}
									onClick={async () => {
										if (
											!window.confirm(
												`Start a one-hour support session as ${managed.email}?`,
											)
										)
											return;
										const ok = await run(
											() =>
												authClient.admin.impersonateUser({
													userId: managed.id,
												}),
											`Started a one-hour support session as ${managed.email}.`,
										);
										if (ok) window.location.reload();
									}}
								>
									Impersonate for one hour
								</Button>
							)}
						<Button
							type="button"
							variant="destructive"
							disabled={
								busy || managed.id === session?.user.id || isLastAdmin(managed)
							}
							onClick={async () => {
								if (
									!window.confirm(
										`Permanently remove ${managed.email} and all of their sessions?`,
									)
								)
									return;
								const ok = await run(
									() => authClient.admin.removeUser({ userId: managed.id }),
									`Removed ${managed.email}.`,
								);
								if (ok) setManagedId(undefined);
							}}
						>
							Remove account
						</Button>
					</div>
				</section>
			)}

			<form
				onSubmit={add}
				className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border p-4 sm:grid-cols-2"
			>
				<h3 className="font-medium sm:col-span-2">Add a person</h3>
				<div className="grid min-w-0 gap-1">
					<Label htmlFor="new-user-name">Name</Label>
					<Input
						id="new-user-name"
						className="w-full min-w-0"
						required
						autoComplete="off"
						value={draft.name}
						onChange={(event) =>
							setDraft({ ...draft, name: event.target.value })
						}
					/>
				</div>
				<div className="grid min-w-0 gap-1">
					<Label htmlFor="new-user-email">Email</Label>
					<Input
						id="new-user-email"
						className="w-full min-w-0"
						type="email"
						required
						autoComplete="off"
						value={draft.email}
						onChange={(event) =>
							setDraft({ ...draft, email: event.target.value })
						}
					/>
				</div>
				{methods.username && (
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="new-user-username">Sign-in username</Label>
						<Input
							id="new-user-username"
							className="w-full min-w-0"
							autoComplete="off"
							autoCapitalize="none"
							minLength={3}
							maxLength={30}
							value={draft.username}
							onChange={(event) =>
								setDraft({ ...draft, username: event.target.value })
							}
						/>
						<p className="text-xs text-muted-foreground">
							3–30 letters, numbers, underscores, or dots. Stored in lowercase.
						</p>
					</div>
				)}
				<div className="grid min-w-0 gap-1">
					<Label htmlFor="new-user-password">Temporary password</Label>
					<Input
						id="new-user-password"
						className="w-full min-w-0"
						type="password"
						required
						minLength={12}
						maxLength={128}
						autoComplete="new-password"
						aria-describedby="new-user-password-hint"
						value={draft.password}
						onChange={(event) =>
							setDraft({ ...draft, password: event.target.value })
						}
					/>
					<p
						id="new-user-password-hint"
						className="text-xs text-muted-foreground"
					>
						12 to 128 characters.
					</p>
				</div>
				<div className="grid min-w-0 gap-1">
					<Label htmlFor="new-user-role">Role</Label>
					<select
						id="new-user-role"
						className="h-11 w-full min-w-0 rounded-md border bg-background px-2 text-sm"
						value={draft.role}
						onChange={(event) =>
							setDraft({ ...draft, role: event.target.value as Role })
						}
					>
						{(Object.keys(roleLabels) as Role[]).map((role) => (
							<option key={role} value={role}>
								{roleLabels[role]}
							</option>
						))}
					</select>
				</div>
				<Button
					type="submit"
					disabled={busy}
					className="sm:col-span-2 sm:justify-self-start"
				>
					<UserPlus aria-hidden className="size-4" /> Add person
				</Button>
			</form>
		</section>
	);
}
