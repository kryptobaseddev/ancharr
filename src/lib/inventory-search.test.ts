import { expect, it } from "vitest";
import {
	describeSearch,
	inventoryRows,
	inventorySearch,
	type SearchList,
	type SearchQuery,
	searchItem,
	searchProblem,
	searchRows,
} from "./inventory-search";

const rows = inventoryRows(
	[
		{
			id: "nas",
			name: "Media NAS",
			role: "NAS",
			ip: "192.0.2.42",
			aliasIps: ["100.64.0.42", "192.0.2.43"],
		},
		{ id: "pc10", name: "PC 10", role: "Computer", ip: "192.0.2.10" },
		{
			id: "pc2",
			name: "pc 2",
			role: "Computer",
			ip: "192.0.2.2",
			status: "planned",
		},
	],
	[
		{
			id: "plex",
			name: "Plex",
			category: "Media",
			ip: "192.0.2.42",
			port: 32400,
			container: "plex",
		},
		{ id: "files", name: "Files", category: "", ip: "192.0.2.42", port: 5000 },
	],
);
const ids = (query?: SearchQuery) =>
	searchRows(inventorySearch, rows, query).rows.map(({ id }) => id);

it("lists the inventory by name and then id until a sort is asked for", () => {
	// Devices and services together; numbers inside names sort as numbers, and case does not matter.
	const byName = [
		"service:files",
		"host:nas",
		"host:pc2",
		"host:pc10",
		"service:plex",
	];
	expect(ids()).toEqual(byName);
	expect(inventorySearch.defaultSort).toEqual({ field: "name" });
	// The order the records arrive in does not matter.
	expect(
		searchRows(inventorySearch, [...rows].reverse()).rows.map(({ id }) => id),
	).toEqual(byName);
	// Equal names fall back to the id, whichever way the names run.
	const twins = inventoryRows(
		[
			{ id: "b", name: "Same", ip: "192.0.2.2" },
			{ id: "a", name: "same", ip: "192.0.2.1" },
		],
		[{ id: "a", name: "SAME", ip: "192.0.2.3", port: 80 }],
	);
	for (const direction of [undefined, "asc", "desc"] as const)
		expect(
			searchRows(
				inventorySearch,
				twins,
				direction && { sort: { field: "name", direction } },
			).rows.map(({ id }) => id),
		).toEqual(["host:a", "host:b", "service:a"]);
	// Naming the default sort changes nothing.
	expect(ids({ sort: { field: "name" } })).toEqual([
		"service:files",
		"host:nas",
		"host:pc2",
		"host:pc10",
		"service:plex",
	]);
	expect(ids({ sort: { field: "type", direction: "desc" } })).toEqual([
		"service:files",
		"service:plex",
		"host:nas",
		"host:pc2",
		"host:pc10",
	]);
	// A row without the value goes last in both directions.
	for (const direction of ["asc", "desc"] as const)
		expect(ids({ sort: { field: "detail", direction } }).at(-1)).toBe(
			"service:files",
		);
});

it("matches every word of a search in any searched field, whatever the case", () => {
	expect(ids({ search: "  MEDIA nas " })).toEqual(["host:nas"]);
	expect(ids({ search: "media" })).toEqual(["host:nas", "service:plex"]);
	expect(ids({ search: "container 32400" })).toEqual(["service:plex"]);
	expect(ids({ search: "nothing here" })).toEqual([]);
});

it("searches, filters and returns every alias IP without changing the primary address", () => {
	expect(ids({ search: "100.64.0.42" })).toEqual(["host:nas"]);
	expect(
		ids({
			filters: [{ field: "aliasIps", op: "eq", value: "192.0.2.43" }],
		}),
	).toEqual(["host:nas"]);
	expect(searchItem(inventorySearch, rows[0])).toMatchObject({
		address: "192.0.2.42",
		aliasIps: ["100.64.0.42", "192.0.2.43"],
	});
});

it("applies every filter with the operators its field allows", () => {
	expect(
		ids({ filters: [{ field: "type", op: "eq", value: "service" }] }),
	).toEqual(["service:files", "service:plex"]);
	expect(
		ids({
			filters: [
				{ field: "type", op: "neq", value: "Service" },
				{ field: "detail", op: "contains", value: "comp" },
				{ field: "status", op: "neq", value: "planned" },
			],
		}),
	).toEqual(["host:pc10"]);
});

it("pages with a total and the next offset, and returns everything without a limit", () => {
	const sort = { field: "name" };
	const whole = ids({ sort });
	const seen: string[] = [];
	let offset: number | null = 0;
	while (offset !== null) {
		const query: SearchQuery = { sort, limit: 2, offset };
		const page = searchRows(inventorySearch, rows, query);
		expect(page.total).toBe(5);
		seen.push(...page.rows.map(({ id }) => id));
		offset = page.nextOffset;
	}
	expect(seen).toEqual(whole);
	expect(searchRows(inventorySearch, rows, { offset: 9 })).toEqual({
		total: 5,
		nextOffset: null,
		rows: [],
	});
});

it("names what is wrong with a query and refuses to run it", () => {
	const problems: [SearchQuery, RegExp][] = [
		[{ filters: [{ field: "secret", op: "eq", value: "x" }] }, /Unknown field/],
		[{ filters: [{ field: "__proto__", op: "eq", value: "x" }] }, /Unknown/],
		[{ filters: [{ field: "type", op: "contains", value: "Dev" }] }, /eq, neq/],
		[{ filters: [{ field: "type", op: "eq", value: "Robot" }] }, /Device/],
		[{ filters: [{ field: "name", op: "gte", value: "a" }] }, /contains/],
		[{ filters: [{ field: "name", op: "eq", value: 4 }] }, /takes text/],
		[{ filters: [{ field: "name", op: "eq", value: " " }] }, /takes text/],
		[{ sort: { field: "password" } }, /Unknown sort field/],
		[{ search: "x".repeat(257) }, /longer/],
		[{ limit: 0 }, /Limit/],
		[{ limit: 201 }, /Limit/],
		[{ offset: -1 }, /Offset/],
		[{ offset: 1.5 }, /Offset/],
		[
			{
				filters: Array.from({ length: 9 }, () => ({
					field: "name",
					op: "eq" as const,
					value: "x",
				})),
			},
			/More than 8/,
		],
	];
	for (const [query, message] of problems) {
		expect(
			searchProblem(inventorySearch, query),
			JSON.stringify(query),
		).toMatch(message);
		expect(() => searchRows(inventorySearch, rows, query)).toThrow(message);
	}
	expect(searchProblem(inventorySearch, { search: "nas", limit: 200 })).toBe(
		undefined,
	);
});

it("compares numbers as numbers and lets any of several values match", () => {
	const list: SearchList<{ id: string; ports: number[]; load?: number }> = {
		label: "Test",
		id: (row) => row.id,
		fields: {
			port: { label: "Port", type: "number", read: (row) => row.ports },
			load: {
				label: "Load",
				type: "number",
				unsearched: true,
				read: (row) => row.load,
			},
		},
	};
	const data = [
		{ id: "a", ports: [80, 8080], load: 9 },
		{ id: "b", ports: [443], load: 10 },
		{ id: "c", ports: [] },
	];
	const found = (query: SearchQuery) =>
		searchRows(list, data, query).rows.map(({ id }) => id);
	// A list with no default order keeps the order its rows are given in.
	expect(found({})).toEqual(["a", "b", "c"]);
	expect(
		searchRows(list, [...data].reverse()).rows.map(({ id }) => id),
	).toEqual(["c", "b", "a"]);
	expect(
		found({ filters: [{ field: "port", op: "gte", value: 8000 }] }),
	).toEqual(["a"]);
	expect(
		found({ filters: [{ field: "port", op: "lte", value: 443 }] }),
	).toEqual(["a", "b"]);
	expect(found({ filters: [{ field: "port", op: "neq", value: 80 }] })).toEqual(
		["b", "c"],
	);
	expect(found({ sort: { field: "load", direction: "desc" } })).toEqual([
		"b",
		"a",
		"c",
	]);
	// Free text reaches a number as its digits, and never an unsearched field.
	expect(found({ search: "808" })).toEqual(["a"]);
	expect(found({ search: "10" })).toEqual([]);
	expect(
		searchProblem(list, {
			filters: [{ field: "port", op: "eq", value: "80" }],
		}),
	).toMatch(/takes a number/);
	expect(searchItem(list, data[0])).toEqual({
		id: "a",
		port: [80, 8080],
		load: 9,
	});
	expect(searchItem(list, data[2])).toEqual({ id: "c", port: [] });
	expect(describeSearch(inventorySearch)).toContain(
		"type (Device|Service: eq, neq)",
	);
});
