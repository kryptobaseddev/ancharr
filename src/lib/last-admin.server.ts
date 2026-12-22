import { APIError, createAuthMiddleware } from "better-auth/api";

const roleChanging = new Set([
	"/admin/set-role",
	"/admin/ban-user",
	"/admin/remove-user",
	"/admin/update-user",
]);

/**
 * hooks.before guard: refuse an admin-plugin call that would leave no active admin.
 * Pass the owner role so this file stays free of the auth instance (no import cycle).
 */
export function lastAdminGuard(ownerRole: string) {
	const hasOwner = (role: unknown) =>
		String(role ?? "")
			.split(",")
			.some((value) => value.trim() === ownerRole);
	return createAuthMiddleware(async (ctx) => {
		if (!roleChanging.has(ctx.path)) return;
		const body = (ctx.body ?? {}) as {
			userId?: string;
			role?: string | string[];
			data?: { role?: unknown; banned?: unknown };
		};
		if (!body.userId) return;
		const demotes =
			ctx.path === "/admin/set-role"
				? !hasOwner([body.role].flat().join(","))
				: ctx.path === "/admin/update-user"
					? body.data?.banned === true ||
						(body.data?.role !== undefined && !hasOwner(body.data.role))
					: true;
		if (!demotes) return;
		type Account = {
			id: string;
			role?: string | null;
			banned?: boolean | null;
		};
		const users = await ctx.context.adapter.findMany<Account>({
			model: "user",
		});
		const target = users.find((user) => user.id === body.userId);
		if (!target || !hasOwner(target.role) || target.banned) return;
		const admins = users.filter((user) => hasOwner(user.role) && !user.banned);
		if (admins.length <= 1)
			throw new APIError("BAD_REQUEST", {
				message: "Keep at least one active admin",
			});
	});
}
