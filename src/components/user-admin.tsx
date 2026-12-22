import { Ban, RefreshCw, ShieldCheck, UserPlus } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { authClient } from "#/lib/auth-client";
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
type Pending = { id: string; kind: "ban" | "revoke" };

const roleLabels: Record<Role, string> = {
	admin: "Admin · manages settings, approvals and changes",
	user: "Member · read-only inventory",
};
const isAdmin = (member: Member) =>
	(member.role ?? "").split(",").some((role) => role.trim() === "admin");

/** Admin-only user management: add people, pick their role, disable access. Never removes the last active admin. */
export function UserAdmin() {
	const { data: session } = authClient.useSession();
	const [users, setUsers] = useState<Member[]>([]);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [pending, setPending] = useState<Pending>();
	const [draft, setDraft] = useState({
		name: "",
		email: "",
		password: "",
		role: "user" as Role,
	});

	const run = useCallback(
		async (
			work: () => Promise<{ error: { message?: string } | null }>,
			done: string,
		) => {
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
		[],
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
		const ok = await run(
			() => authClient.admin.createUser(draft),
			`Added ${draft.email}. Share the password privately; they can change it after signing in.`,
		);
		if (ok) setDraft({ name: "", email: "", password: "", role: "user" });
	}

	return (
		<section aria-labelledby="user-admin-title" className="space-y-6">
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

			<output aria-live="polite" className="block min-h-5 text-sm">
				{notice}
			</output>

			<ul className="divide-y rounded-lg border">
				{users.map((user) => {
					const self = user.id === session?.user.id;
					const locked = isLastAdmin(user);
					return (
						<li key={user.id} className="flex flex-wrap items-center gap-3 p-3">
							<div className="min-w-0 flex-1">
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
								<span className="flex items-center gap-2">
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
								<span className="flex items-center gap-2">
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() => setPending({ id: user.id, kind: "revoke" })}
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
													() => authClient.admin.unbanUser({ userId: user.id }),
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
						</li>
					);
				})}
			</ul>

			<form
				onSubmit={add}
				className="grid gap-3 rounded-lg border p-4 sm:grid-cols-2"
			>
				<h3 className="font-medium sm:col-span-2">Add a person</h3>
				<div className="grid gap-1">
					<Label htmlFor="new-user-name">Name</Label>
					<Input
						id="new-user-name"
						required
						autoComplete="off"
						value={draft.name}
						onChange={(event) =>
							setDraft({ ...draft, name: event.target.value })
						}
					/>
				</div>
				<div className="grid gap-1">
					<Label htmlFor="new-user-email">Email</Label>
					<Input
						id="new-user-email"
						type="email"
						required
						autoComplete="off"
						value={draft.email}
						onChange={(event) =>
							setDraft({ ...draft, email: event.target.value })
						}
					/>
				</div>
				<div className="grid gap-1">
					<Label htmlFor="new-user-password">Temporary password</Label>
					<Input
						id="new-user-password"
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
				<div className="grid gap-1">
					<Label htmlFor="new-user-role">Role</Label>
					<select
						id="new-user-role"
						className="h-11 rounded-md border bg-background px-2 text-sm"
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
