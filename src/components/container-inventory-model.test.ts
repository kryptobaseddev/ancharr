import { expect, it } from "vitest";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import {
	containerInventory,
	containerStacks,
	dockerHostVitals,
	matchesFilter,
	matchesSearch,
	parsePorts,
	portSummary,
} from "./container-inventory-model";
import type { HubService } from "./hub-data";

const now = Date.parse("2030-01-02T12:00:00Z");
const docker = (
	id: string,
	checkedAt: string,
	items: ReadingItem[],
	ok = true,
): Provider => ({
	id,
	driver: "docker",
	name: `Docker ${id}`,
	baseUrl: "http://192.0.2.5:2375",
	updatedAt: "2030-01-01T00:00:00Z",
	reading: { ok, checkedAt, detail: "", items },
});
const item = (
	name: string,
	labels: Record<string, string>,
	status = "running",
) => ({
	id: `container:${name}`,
	name,
	kind: "container" as const,
	status,
	labels,
});
const recorded = [
	{
		id: "jellyfin",
		name: "Jellyfin",
		container: "jellyfin",
		ip: "192.0.2.42",
		port: 8096,
	},
] as unknown as HubService[];

it("re-validates stored ports and drops malformed pairs", () => {
	expect(parsePorts("80:8080, 0:1,70000:1,a:b,443:8443")).toEqual([
		{ host: 80, internal: 8080 },
		{ host: 443, internal: 8443 },
	]);
	expect(parsePorts(undefined)).toEqual([]);
	expect(portSummary([], true)).toBe(
		"No published TCP port reported in this check",
	);
	expect(portSummary([], false)).toBe("Ports not recorded in this reading");
});

it("reports per-source state, stale and future checks, and suggests only safe links", () => {
	const { sources, rows } = containerInventory(
		[
			docker("a", "2030-01-02T11:00:00Z", [
				item("jellyfin", {
					state: "running",
					health: "healthy",
					ports: "8096:8096",
				}),
				item("bazarr", { state: "running", ports: "6767:6767" }),
				item("multi", { state: "running", ports: "80:80,443:443" }),
				item("backup", { state: "exited" }, "exited"),
			]),
			docker("b", "2029-12-30T00:00:00Z", [
				item("bazarr", { state: "running", ports: "6767:6767" }),
			]),
			docker("c", "2030-01-03T12:00:00Z", [
				item("radarr", { state: "running" }),
			]),
			docker("d", "2030-01-02T11:00:00Z", [], false),
			{ ...docker("e", "", []), reading: undefined },
		],
		recorded,
		now,
	);
	expect(sources.map((s) => [s.id, s.state, s.stale, s.count])).toEqual([
		["a", "ok", false, 4],
		["b", "ok", true, 1],
		["c", "ok", true, 1],
		["d", "failed", false, 0],
		["e", "pending", false, 0],
	]);
	const by = (key: string) => rows.find((r) => r.key === key);
	// Same container name is a candidate only, and is never offered for linking again.
	expect(by("a:container:jellyfin")).toMatchObject({
		candidates: recorded,
		suggestion: undefined,
	});
	expect(by("a:container:bazarr")).toMatchObject({
		duplicate: true,
		suggestion: {
			container: "bazarr",
			name: "bazarr",
			port: "6767",
			sourceName: "Docker a",
		},
	});
	expect(by("a:container:backup")?.portsKnown).toBe(true);
	// Several host ports are choices, so none is prefilled.
	expect(by("a:container:multi")?.suggestion?.port).toBe("");
	// Stale and future-dated readings offer no prefill.
	expect(by("b:container:bazarr")?.suggestion).toBeUndefined();
	expect(by("c:container:radarr")?.suggestion).toBeUndefined();
});

it("indexes candidates and duplicates instead of rescanning services per container", () => {
	let reads = 0;
	const observed = recorded.map(
		(service) =>
			new Proxy(service, {
				get(target, key, receiver) {
					if (key === "container") reads += 1;
					return Reflect.get(target, key, receiver);
				},
			}),
	);
	const many = Array.from({ length: 50 }, () =>
		item("jellyfin", { state: "running", ports: "8096:8096" }),
	);
	const { rows } = containerInventory(
		[
			docker("a", "2030-01-02T11:00:00Z", many),
			docker("b", "2030-01-02T11:00:00Z", many),
		],
		observed,
		now,
	);
	expect(rows.every((row) => row.duplicate)).toBe(true);
	expect(reads).toBeLessThanOrEqual(recorded.length);
});

it("groups Compose projects from Docker labels and keeps invalid metrics unknown", () => {
	const { rows } = containerInventory(
		[
			docker("a", "2030-01-02T11:00:00Z", [
				item("unstacked", { state: "running", cpu: "-1", memory: "bad" }),
				item("zeta", {
					state: "running",
					stack: "media",
					cpu: "12.5",
					memory: "40.0",
					memoryBytes: "838860800",
				}),
				item("alpha", { state: "running", stack: "media" }),
			]),
		],
		[],
		now,
	);
	expect(rows.map((row) => row.name)).toEqual(["alpha", "zeta", "unstacked"]);
	expect(
		containerStacks(rows).map((group) => [
			group.name,
			group.rows.map((row) => row.name),
		]),
	).toEqual([
		["Media stack", ["alpha", "zeta"]],
		["No Compose stack reported", ["unstacked"]],
	]);
	expect(containerStacks([])).toEqual([]);
	// The same project name on another Docker host is another stack.
	expect(
		containerStacks([
			...rows,
			{ ...rows[0], key: "other", providerId: "b", source: "Cabin Docker" },
		]).map(({ name, rows }) => [name, rows.length]),
	).toEqual([
		[`Media stack · ${rows[0].source}`, 2],
		[`No Compose stack reported · ${rows[0].source}`, 1],
		["Media stack · Cabin Docker", 1],
	]);
	expect(rows[1]).toMatchObject({
		stack: "media",
		cpu: 12.5,
		memory: 40,
		memoryBytes: 838860800,
	});
	expect(rows[2].cpu).toBeUndefined();
	expect(rows[2].memory).toBeUndefined();
	expect(matchesSearch(rows[1], "media")).toBe(true);
});

it("uses only CPU and memory actually reported by that Docker reading", () => {
	const provider = docker("a", "2030-01-02T11:00:00Z", []);
	const reading = provider.reading;
	if (!reading) throw new Error("Expected a synthetic reading");
	expect(dockerHostVitals(provider)).toEqual([]);
	const partial = {
		...provider,
		reading: { ...reading, vitals: { cpu: 21.4 } },
	};
	expect(dockerHostVitals(partial)).toEqual([["CPU", "21%"]]);
	const full = {
		...provider,
		reading: { ...reading, vitals: { cpu: 0, memory: 42 } },
	};
	expect(dockerHostVitals(full)).toEqual([
		["CPU", "0%"],
		["Memory", "42%"],
	]);
	const failed = {
		...full,
		reading: { ...full.reading, ok: false },
	};
	expect(dockerHostVitals(failed)).toEqual([]);
	expect(dockerHostVitals({ ...full, driver: "synology" })).toEqual([]);
});

it("flags capped sources and filters by state and search", () => {
	const many = Array.from({ length: 200 }, (_, i) =>
		item(`c${i}`, { state: "running" }),
	);
	const { sources, rows } = containerInventory(
		[docker("a", "2030-01-02T11:00:00Z", many)],
		[],
		now,
	);
	expect(sources[0]).toMatchObject({ truncated: true, count: 200 });
	const [first] = rows;
	expect(matchesFilter(first, "running")).toBe(true);
	expect(matchesFilter(first, "stopped")).toBe(false);
	expect(matchesFilter({ ...first, health: "unhealthy" }, "attention")).toBe(
		true,
	);
	expect(matchesSearch(first, "C0")).toBe(true);
	expect(matchesSearch(first, "nothing")).toBe(false);
});
