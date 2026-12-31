import { useEffect, useMemo, useState } from "react";
import { deviceCategory } from "#/lib/discovery/device-category";
import type { HubHost } from "./hub-data";
import { Input } from "./ui/input";

export { deviceCategory } from "#/lib/discovery/device-category";

/** Shared controls for inventory, host selection and device discovery. */
export function useDeviceFilter<
	T extends Pick<HubHost, "name" | "role" | "ip" | "aliasIps">,
>(
	hosts: readonly T[],
	{ search = true, scope }: { search?: boolean; scope?: string } = {},
) {
	const [query, setQuery] = useState("");
	const [chosenCategory, setCategory] = useState("");
	const [chosenRole, setRole] = useState("");
	const term = query.trim().toLowerCase();
	const roles = [...new Set(hosts.map((h) => h.role))].sort();
	const categories = [...new Set(roles.map(deviceCategory))].sort();
	const category = categories.find((value) => value === chosenCategory) ?? "";
	const visibleRoles = roles.filter(
		(value) => !category || deviceCategory(value) === category,
	);
	const role = visibleRoles.includes(chosenRole) ? chosenRole : "";
	useEffect(() => {
		if (chosenCategory && !category) setCategory("");
		if (chosenRole && !role) setRole("");
	}, [category, chosenCategory, chosenRole, role]);
	const suffix = scope ? ` · ${scope}` : "";
	const filtered = useMemo(
		() =>
			hosts.filter(
				(h) =>
					(!category || deviceCategory(h.role) === category) &&
					(!role || h.role === role) &&
					(!term ||
						[
							h.name,
							h.ip,
							...(h.aliasIps ?? []),
							h.role,
							deviceCategory(h.role),
						].some((value) => value.toLowerCase().includes(term))),
			),
		[category, hosts, role, term],
	);
	const controls = (
		<div className="grid grid-cols-2 gap-2">
			{search && (
				<Input
					className="col-span-2 h-11"
					type="search"
					aria-label={`Search ${scope ?? "devices"}`}
					placeholder="Name, IP, category or role"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.preventDefault();
					}}
				/>
			)}
			<select
				className="h-11 min-w-0 rounded-md border bg-card px-2"
				aria-label={`Device category${suffix}`}
				value={category}
				onChange={(event) => {
					setCategory(event.target.value);
					setRole("");
				}}
			>
				<option value="">All categories</option>
				{categories.map((value) => (
					<option key={value}>{value}</option>
				))}
			</select>
			<select
				className="h-11 min-w-0 rounded-md border bg-card px-2"
				aria-label={`Device role${suffix}`}
				value={role}
				onChange={(event) => setRole(event.target.value)}
			>
				<option value="">All roles</option>
				{visibleRoles.map((value) => (
					<option key={value}>{value}</option>
				))}
			</select>
		</div>
	);
	return { filtered, controls, active: Boolean(term || category || role) };
}
