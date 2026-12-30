import { extractContainerId } from "#/lib/adapters/docker-logs";
import type { Provider, Vitals } from "#/lib/adapters/providers";
import {
	type SearchList,
	type SearchQuery,
	searchRows,
} from "#/lib/inventory-search";
import type { HubService } from "./hub-data";

/** The connector and the reading store both keep at most this many items per check. */
export const containerCap = 200;
/** A confirmed check older than this is shown as stale and offers no Link prefill. */
export const staleAfterMs = 24 * 60 * 60_000;

const states = [
	"created",
	"running",
	"paused",
	"restarting",
	"removing",
	"exited",
	"dead",
];
const healths = ["healthy", "unhealthy", "starting"];
// Same rule the Add Service form applies to container names.
const containerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type ContainerFilter = "all" | "running" | "stopped" | "attention";

export interface PortPair {
	host: number;
	internal: number;
}

/** Values a confirmed reading can safely prefill; the device is never part of it. */
export interface ServiceSuggestion {
	key: string;
	sourceName: string;
	container: string;
	name: string;
	port: string;
	ports: PortPair[];
	portsKnown: boolean;
}

export interface ContainerLogTarget {
	providerId: string;
	providerName: string;
	containerId: string;
	containerName: string;
}

export interface ContainerRow {
	key: string;
	providerId: string;
	/** Validated hex container ID when present in a confirmed Docker reading. */
	containerId?: string;
	source: string;
	checkedAt: string;
	stale: boolean;
	name: string;
	image?: string;
	state?: string;
	health?: string;
	stack?: string;
	cpu?: number;
	memory?: number;
	memoryBytes?: number;
	detail?: string;
	ports: PortPair[];
	/** False on readings saved before ports were recorded, so absence is unknown there. */
	portsKnown: boolean;
	/** Recorded services with the same container name: a candidate, never proof of pairing. */
	candidates: HubService[];
	/** The same container name appears in another Docker source. */
	duplicate: boolean;
	suggestion?: ServiceSuggestion;
}

export interface ContainerSource {
	id: string;
	name: string;
	state: "ok" | "failed" | "pending";
	checkedAt?: string;
	stale: boolean;
	count: number;
	/** The check hit the item cap, so more containers may exist. */
	truncated: boolean;
}

/** Only processor and memory percentages present on a successful Docker reading. */
export function dockerHostVitals(provider: Provider): [string, string][] {
	if (provider.driver !== "docker" || !provider.reading?.ok) return [];
	const vitals: Vitals = provider.reading.vitals ?? {};
	return (
		[
			["CPU", vitals.cpu],
			["Memory", vitals.memory],
		] as const
	).flatMap(([label, value]): [string, string][] =>
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= 100
			? [[label, `${Math.round(value)}%`]]
			: [],
	);
}

export interface ContainerStack {
	key: string;
	name: string;
	rows: ContainerRow[];
}

/** Compose projects as shown, one per Docker connection: an equal name elsewhere is another stack. */
export function containerStacks(rows: ContainerRow[]): ContainerStack[] {
	const groups = new Map<string, ContainerRow[]>();
	for (const row of rows) {
		const key = `${row.providerId}\n${row.stack?.trim() ?? ""}`;
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	const several = new Set(rows.map((row) => row.providerId)).size > 1;
	return [...groups].map(([key, grouped]) => {
		const stack = grouped[0].stack?.trim();
		const name = stack
			? `${stack[0].toUpperCase()}${stack.slice(1)} stack`
			: "No Compose stack reported";
		return {
			key,
			name: several ? `${name} · ${grouped[0].source}` : name,
			rows: grouped,
		};
	});
}

const isPort = (value: number) =>
	Number.isInteger(value) && value >= 1 && value <= 65535;

function readingNumber(value?: string): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Re-validates the stored "host:internal" list; anything malformed is dropped. */
export function parsePorts(value?: string): PortPair[] {
	const pairs: PortPair[] = [];
	for (const part of (value ?? "").split(",").slice(0, 8)) {
		const match = /^(\d{1,5}):(\d{1,5})$/.exec(part.trim());
		if (!match) continue;
		const [host, internal] = [Number(match[1]), Number(match[2])];
		if (isPort(host) && isPort(internal)) pairs.push({ host, internal });
	}
	return pairs;
}

export function portText(ports: PortPair[]): string {
	return ports.map((p) => `${p.host} → ${p.internal}`).join(", ");
}

/** Honest port wording: older readings never recorded ports, so say so instead of "none". */
export function portSummary(ports: PortPair[], known: boolean): string {
	return ports.length
		? portText(ports)
		: known
			? "No published TCP port reported in this check"
			: "Ports not recorded in this reading";
}

/** Confirmed Docker readings per source, with honest per-source state and no automatic pairing. */
export function containerInventory(
	providers: Provider[],
	services: HubService[],
	now: number,
): { sources: ContainerSource[]; rows: ContainerRow[] } {
	const servicesByContainer = new Map<string, HubService[]>();
	for (const service of services) {
		const container = service.container;
		if (typeof container !== "string") continue;
		const matches = servicesByContainer.get(container);
		if (matches) matches.push(service);
		else servicesByContainer.set(container, [service]);
	}
	const providersByName = new Map<string, Set<string>>();
	const docker = providers.filter((p) => p.driver === "docker");
	const sources: ContainerSource[] = [];
	const rows: ContainerRow[] = [];
	for (const provider of docker) {
		const reading = provider.reading;
		const checked = reading ? Date.parse(reading.checkedAt) : Number.NaN;
		// A future timestamp (clock skew or a bad record) is never treated as fresh.
		const stale =
			!Number.isFinite(checked) ||
			now - checked > staleAfterMs ||
			checked > now + 5 * 60_000;
		const items = reading?.ok
			? reading.items.filter((item) => item.kind === "container")
			: [];
		sources.push({
			id: provider.id,
			name: provider.name,
			state: !reading ? "pending" : reading.ok ? "ok" : "failed",
			checkedAt: reading?.checkedAt,
			stale: Boolean(reading) && stale,
			count: items.length,
			truncated: (reading?.items.length ?? 0) >= containerCap,
		});
		for (const item of items) {
			const labels = item.labels ?? {};
			// Readings saved before labels existed carry the state or health in status only.
			const state = states.includes(labels.state ?? "")
				? labels.state
				: states.includes(item.status)
					? item.status
					: undefined;
			const health = healths.includes(labels.health ?? "")
				? labels.health
				: healths.includes(item.status)
					? item.status
					: undefined;
			const ports = parsePorts(labels.ports);
			const portsKnown = "state" in labels || "ports" in labels;
			const key = `${provider.id}:${item.id}`;
			const hostPorts = [...new Set(ports.map((p) => p.host))];
			const candidates = servicesByContainer.get(item.name) ?? [];
			const name =
				item.name.length >= 2 && /[a-z0-9]/i.test(item.name)
					? item.name.slice(0, 80)
					: "";
			const providerIds = providersByName.get(item.name);
			if (providerIds) providerIds.add(provider.id);
			else providersByName.set(item.name, new Set([provider.id]));
			rows.push({
				key,
				providerId: provider.id,
				containerId: extractContainerId(item.id) ?? undefined,
				source: provider.name,
				checkedAt: reading?.checkedAt ?? "",
				stale,
				name: item.name,
				image: labels.image,
				state,
				health,
				stack: labels.stack || undefined,
				cpu: readingNumber(labels.cpu),
				memory: readingNumber(labels.memory),
				memoryBytes: readingNumber(labels.memoryBytes),
				detail: item.detail,
				ports,
				portsKnown,
				candidates,
				duplicate: false,
				suggestion:
					!stale && !candidates.length && containerName.test(item.name)
						? {
								key,
								sourceName: provider.name,
								container: item.name,
								name,
								// Several host ports are choices for the admin, so none is prefilled.
								port: hostPorts.length === 1 ? String(hostPorts[0]) : "",
								ports,
								portsKnown,
							}
						: undefined,
			});
		}
	}
	for (const row of rows)
		row.duplicate = (providersByName.get(row.name)?.size ?? 0) > 1;
	rows.sort(
		(a, b) =>
			(a.stack ?? "￿").localeCompare(b.stack ?? "￿") ||
			a.name.localeCompare(b.name) ||
			a.source.localeCompare(b.source),
	);
	return { sources, rows };
}

const conditions = (row: ContainerRow) => [
	row.state === "running" ? "running" : row.state && "stopped",
	(row.health === "unhealthy" ||
		row.state === "restarting" ||
		row.state === "dead") &&
		"attention",
];

/** What the Containers page searches, filters and sorts by. /api/kb and the agent tools use it too. */
export const containerSearch: SearchList<ContainerRow> = {
	label: "Docker containers from the latest confirmed checks",
	id: (row) => row.key,
	fields: {
		name: { label: "Container", type: "text", read: (row) => row.name },
		image: { label: "Image", type: "text", read: (row) => row.image },
		state: {
			label: "State",
			type: "choice",
			values: states,
			read: (row) => row.state,
		},
		health: {
			label: "Healthcheck",
			type: "choice",
			values: healths,
			read: (row) => row.health,
		},
		stack: { label: "Compose stack", type: "text", read: (row) => row.stack },
		source: { label: "Source", type: "text", read: (row) => row.source },
		port: {
			label: "Published TCP",
			type: "number",
			read: (row) => row.ports.flatMap((p) => [p.host, p.internal]),
		},
		service: {
			label: "Hub service",
			type: "text",
			read: (row) => row.candidates.map((s) => s.name),
		},
		cpu: {
			label: "CPU",
			type: "number",
			unsearched: true,
			read: (row) => row.cpu,
		},
		memory: {
			label: "Memory",
			type: "number",
			unsearched: true,
			read: (row) => row.memoryBytes,
		},
		condition: {
			label: "Condition",
			type: "choice",
			values: ["running", "stopped", "attention"],
			unsearched: true,
			read: (row) => conditions(row).filter((value) => value !== false),
		},
	},
};

/**
 * The Containers page's rows for a query. The shared search matches and orders them, as it does
 * for /api/kb and the agent tools; the page then keeps each Compose stack together, so the order
 * inside a stack is the order of that flat list.
 */
export function containerGroups(
	rows: ContainerRow[],
	query: SearchQuery,
): ContainerStack[] {
	return containerStacks(searchRows(containerSearch, rows, query).rows);
}

export function matchesFilter(row: ContainerRow, filter: ContainerFilter) {
	return (
		filter === "all" ||
		searchRows(containerSearch, [row], {
			filters: [{ field: "condition", op: "eq", value: filter }],
		}).total === 1
	);
}

export function matchesSearch(row: ContainerRow, query: string) {
	return searchRows(containerSearch, [row], { search: query }).total === 1;
}
