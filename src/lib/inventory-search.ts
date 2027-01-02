/**
 * One search contract for the hub's inventory lists. The pages, /api/kb, Hub AI and MCP validate
 * and match with these definitions, so one query means the same thing everywhere. Browser-safe.
 */
import { deviceCategory } from "#/lib/discovery/device-category";

type Scalar = string | number | undefined;

export interface SearchField<Row> {
	label: string;
	type: "text" | "choice" | "number";
	/** Every value a choice field can have. */
	values?: readonly string[];
	/** Several values when any of them may match, such as each published port. */
	read: (row: Row) => Scalar | Scalar[];
	/** Left out of the free-text search; filters and sorting still reach it. */
	unsearched?: true;
}

export interface SearchList<Row> {
	label: string;
	id: (row: Row) => string;
	fields: Record<string, SearchField<Row>>;
	/** The order of a query that names no sort. Without it rows keep the order they are given in. */
	defaultSort?: { field: string; direction?: "asc" | "desc" };
}

export const searchOperators = ["contains", "eq", "neq", "gte", "lte"] as const;
export type SearchOperator = (typeof searchOperators)[number];

const operatorsFor: Record<SearchField<never>["type"], SearchOperator[]> = {
	text: ["contains", "eq", "neq"],
	choice: ["eq", "neq"],
	number: ["eq", "neq", "gte", "lte"],
};

export interface SearchFilter {
	field: string;
	op: SearchOperator;
	value: string | number;
}

export interface SearchQuery {
	/** Every word must appear in some searched field. Case does not matter. */
	search?: string;
	/** All of them must hold. */
	filters?: readonly SearchFilter[];
	/** Without it the list's own default order applies. Equal values fall back to the row id. */
	sort?: { field: string; direction?: "asc" | "desc" };
	/** Without it every matching row from offset on is returned. */
	limit?: number;
	offset?: number;
}

export const searchLimits = {
	text: 256,
	filters: 8,
	limit: 200,
	defaultLimit: 50,
	offset: 100_000,
} as const;

const whole = (value: unknown, min: number, max: number) =>
	Number.isInteger(value) && Number(value) >= min && Number(value) <= max;

/** Why a query cannot run against this list, in words a caller can act on. */
export function searchProblem<Row>(
	list: SearchList<Row>,
	query: SearchQuery,
): string | undefined {
	const names = Object.keys(list.fields).join(", ");
	if ((query.search?.length ?? 0) > searchLimits.text)
		return `Search text is longer than ${searchLimits.text} characters`;
	if ((query.filters?.length ?? 0) > searchLimits.filters)
		return `More than ${searchLimits.filters} filters`;
	for (const { field, op, value } of query.filters ?? []) {
		const known = Object.hasOwn(list.fields, field) && list.fields[field];
		if (!known) return `Unknown field "${field}". Fields: ${names}`;
		if (!operatorsFor[known.type].includes(op))
			return `Field "${field}" takes ${operatorsFor[known.type].join(", ")}`;
		if (known.type === "number") {
			if (typeof value !== "number" || !Number.isFinite(value))
				return `Field "${field}" takes a number`;
			continue;
		}
		if (
			typeof value !== "string" ||
			!value.trim() ||
			value.length > searchLimits.text
		)
			return `Field "${field}" takes text`;
		if (
			known.values &&
			!known.values.some((choice) => same(choice, value.trim()))
		)
			return `Field "${field}" takes ${known.values.join(", ")}`;
	}
	if (query.sort && !Object.hasOwn(list.fields, query.sort.field))
		return `Unknown sort field "${query.sort.field}". Fields: ${names}`;
	if (query.limit !== undefined && !whole(query.limit, 1, searchLimits.limit))
		return `Limit is a whole number from 1 to ${searchLimits.limit}`;
	if (
		query.offset !== undefined &&
		!whole(query.offset, 0, searchLimits.offset)
	)
		return `Offset is a whole number from 0 to ${searchLimits.offset}`;
	return undefined;
}

const lower = (value: string | number) => String(value).toLowerCase();
const same = (a: string | number, b: string | number) => lower(a) === lower(b);

function valuesOf<Row>(field: SearchField<Row>, row: Row): (string | number)[] {
	const read = field.read(row);
	return (Array.isArray(read) ? read : [read]).filter(
		(value): value is string | number => value !== undefined && value !== "",
	);
}

function holds<Row>(list: SearchList<Row>, row: Row, filter: SearchFilter) {
	const values = valuesOf(list.fields[filter.field], row);
	const wanted =
		typeof filter.value === "string" ? filter.value.trim() : filter.value;
	if (filter.op === "contains")
		return values.some((value) => lower(value).includes(lower(wanted)));
	if (filter.op === "eq") return values.some((value) => same(value, wanted));
	if (filter.op === "neq") return !values.some((value) => same(value, wanted));
	return values.some(
		(value) =>
			typeof value === "number" &&
			typeof wanted === "number" &&
			(filter.op === "gte" ? value >= wanted : value <= wanted),
	);
}

/** One fixed locale, so the browser and the server put rows in the same order. */
const collator = new Intl.Collator("en", {
	numeric: true,
	sensitivity: "base",
});

/**
 * Match, order and page rows. The caller has already decided which rows the reader may see:
 * nothing here grants access. An invalid query throws; check it with searchProblem first.
 */
export function searchRows<Row, Got extends Row>(
	list: SearchList<Row>,
	rows: readonly Got[],
	query: SearchQuery = {},
): { total: number; nextOffset: number | null; rows: Got[] } {
	const problem = searchProblem(list, query);
	if (problem) throw new Error(problem);
	const words = lower(query.search ?? "")
		.split(/\s+/)
		.filter(Boolean);
	const searched = Object.values(list.fields).filter(
		(field) => !field.unsearched,
	);
	const matching = rows.filter((row) => {
		if (!(query.filters ?? []).every((filter) => holds(list, row, filter)))
			return false;
		if (!words.length) return true;
		const text = searched.flatMap((field) => valuesOf(field, row).map(lower));
		return words.every((word) => text.some((value) => value.includes(word)));
	});
	const sort = query.sort ?? list.defaultSort;
	if (sort) {
		const field = list.fields[sort.field];
		const turn = sort.direction === "desc" ? -1 : 1;
		const keyed = matching.map((row) => ({
			row,
			key: valuesOf(field, row)[0],
			id: list.id(row),
		}));
		keyed.sort((a, b) => {
			// A row without the value goes last whichever way the rest runs.
			if (a.key === undefined || b.key === undefined)
				return a.key === b.key
					? collator.compare(a.id, b.id)
					: a.key === undefined
						? 1
						: -1;
			const order =
				typeof a.key === "number" && typeof b.key === "number"
					? a.key - b.key
					: collator.compare(String(a.key), String(b.key));
			return order * turn || collator.compare(a.id, b.id);
		});
		matching.splice(0, matching.length, ...keyed.map(({ row }) => row));
	}
	const offset = query.offset ?? 0;
	const end =
		query.limit === undefined ? matching.length : offset + query.limit;
	return {
		total: matching.length,
		nextOffset: end < matching.length ? end : null,
		rows: matching.slice(offset, end),
	};
}

/** A row as every caller gets it: its id and the values the fields read. */
export function searchItem<Row>(list: SearchList<Row>, row: Row) {
	const item: Record<string, string | number | (string | number)[]> = {
		id: list.id(row),
	};
	for (const [name, field] of Object.entries(list.fields)) {
		const read = field.read(row);
		const values = valuesOf(field, row);
		if (Array.isArray(read)) item[name] = values;
		else if (values.length) item[name] = values[0];
	}
	return item;
}

/** The fields and operators of a list, for a tool description. */
export function describeSearch(list: SearchList<never>): string {
	return Object.entries(list.fields)
		.map(
			([name, field]) =>
				`${name} (${field.values?.join("|") ?? field.type}: ${operatorsFor[field.type].join(", ")})`,
		)
		.join("; ");
}

interface DeviceRecord {
	id: string;
	name: string;
	role?: string;
	ip: string;
	aliasIps?: string[];
	status?: string;
	provenance?: unknown;
}
interface ServiceRecord {
	id: string;
	name: string;
	category?: string;
	ip: string;
	port: number;
	container?: string | null;
}

/** A saved device or service as the Devices page lists it. */
export interface InventoryRow<
	Host extends DeviceRecord = DeviceRecord,
	Service extends ServiceRecord = ServiceRecord,
> {
	id: string;
	name: string;
	type: "Device" | "Service";
	address: string;
	detail: string;
	category?: string;
	status: string;
	host?: Host;
	service?: Service;
}

export function inventoryRows<
	Host extends DeviceRecord,
	Service extends ServiceRecord,
>(hosts: readonly Host[], services: readonly Service[]) {
	return [
		...hosts.map(
			(host): InventoryRow<Host, Service> => ({
				id: `host:${host.id}`,
				name: host.name,
				type: "Device",
				address: host.ip,
				detail: host.role ?? "",
				// An unconfirmed agent role must not reappear through its derived category.
				category: host.provenance ? undefined : deviceCategory(host.role ?? ""),
				status: host.status ?? "Recorded",
				host,
			}),
		),
		...services.map(
			(service): InventoryRow<Host, Service> => ({
				id: `service:${service.id}`,
				name: service.name,
				type: "Service",
				address: `${service.ip}:${service.port}`,
				detail: service.category ?? "",
				category: service.category,
				status: service.container ? "Container" : "Recorded",
				service,
			}),
		),
	];
}

/** Saved devices and services, by name and then by id until a sort says otherwise. */
export const inventorySearch: SearchList<InventoryRow> = {
	label: "Saved devices and services",
	id: (row) => row.id,
	defaultSort: { field: "name" },
	fields: {
		name: { label: "Name", type: "text", read: (row) => row.name },
		type: {
			label: "Type",
			type: "choice",
			values: ["Device", "Service"],
			read: (row) => row.type,
		},
		category: {
			label: "Category",
			type: "text",
			read: (row) => row.category,
		},
		role: {
			label: "Role",
			type: "text",
			read: (row) => row.host?.role,
			unsearched: true,
		},
		address: { label: "Address", type: "text", read: (row) => row.address },
		aliasIps: {
			label: "Alias IPs",
			type: "text",
			read: (row) =>
				row.host?.aliasIps?.length ? row.host.aliasIps : undefined,
		},
		detail: { label: "Details", type: "text", read: (row) => row.detail },
		status: { label: "Status", type: "text", read: (row) => row.status },
	},
};
