import { afterEach, expect, it, vi } from "vitest";
import {
	dockerStatsContainerCap,
	dockerStatsTimeLimitMs,
	dockerStatsValues,
	readDockerStats,
} from "./docker-stats.server";

afterEach(() => vi.useRealTimers());

const snapshot = (
	memoryStats: Record<string, number> = { total_inactive_file: 200 },
) => ({
	cpu_stats: {
		cpu_usage: { total_usage: 300, percpu_usage: [150, 150] },
		system_cpu_usage: 1_000,
		online_cpus: 2,
	},
	precpu_stats: {
		cpu_usage: { total_usage: 100 },
		system_cpu_usage: 500,
	},
	memory_stats: { usage: 1_000, limit: 2_000, stats: memoryStats },
});

it("calculates processor and cgroup v1 memory from valid counters", () => {
	expect(dockerStatsValues(snapshot())).toEqual({
		cpu: 80,
		memory: 40,
		memoryBytes: 800,
	});
});

it("uses cgroup v2 inactive_file and falls back to the per-CPU count", () => {
	const value = snapshot({ inactive_file: 250 });
	value.cpu_stats.online_cpus = 0;
	expect(dockerStatsValues(value)).toEqual({
		cpu: 80,
		memory: 37.5,
		memoryBytes: 750,
	});
});

it("reports zero CPU when container counters are unchanged but system time advances", () => {
	const value = snapshot();
	value.precpu_stats.cpu_usage.total_usage =
		value.cpu_stats.cpu_usage.total_usage;
	expect(dockerStatsValues(value).cpu).toBe(0);
});

it("leaves missing, invalid and inconsistent measurements unread", () => {
	expect(dockerStatsValues({})).toEqual({});
	expect(
		dockerStatsValues({
			...snapshot(),
			precpu_stats: {
				cpu_usage: { total_usage: 300 },
				system_cpu_usage: 1_000,
			},
		}).cpu,
	).toBeUndefined();
	expect(
		dockerStatsValues(snapshot({ total_inactive_file: 1_001 })).memory,
	).toBeUndefined();
	expect(
		dockerStatsValues(snapshot({ total_inactive_file: -1 })).memoryBytes,
	).toBeUndefined();
	expect(
		dockerStatsValues({
			...snapshot({ total_inactive_file: 0 }),
			memory_stats: { usage: 3_000, limit: 2_000, stats: {} },
		}).memory,
	).toBeUndefined();
});

it("caps one-shot reads at 20 running containers with concurrency two", async () => {
	const containers = Array.from({ length: 25 }, (_, index) => ({
		Id: index.toString(16).padStart(64, "0"),
		State: "running",
	}));
	containers.push({ Id: "f".repeat(64), State: "exited" });
	const calls: string[] = [];
	let active = 0;
	let maximumActive = 0;
	const result = await readDockerStats(
		containers,
		async (path) => {
			calls.push(path);
			if (path === "/version") return { ApiVersion: "1.57" };
			active += 1;
			maximumActive = Math.max(maximumActive, active);
			await Promise.resolve();
			active -= 1;
			return snapshot();
		},
		{},
	);
	expect(result.size).toBe(dockerStatsContainerCap);
	expect(calls).toHaveLength(2 * dockerStatsContainerCap + 1);
	expect(maximumActive).toBeLessThanOrEqual(2);
	expect(
		calls
			.slice(1)
			.every((path) => path.endsWith("/stats?stream=false&one-shot=true")),
	).toBe(true);
	expect(calls.some((path) => path.includes(`${"f".repeat(64)}/stats`))).toBe(
		false,
	);
});

it("works CPU out from two samples, because a one-shot answer has no previous one", async () => {
	const id = "a".repeat(64);
	let reads = 0;
	const oneShot = (total: number, system: number) => ({
		...snapshot(),
		cpu_stats: {
			cpu_usage: { total_usage: total },
			system_cpu_usage: system,
			online_cpus: 2,
		},
		precpu_stats: { cpu_usage: { total_usage: 0 } },
	});
	const read = (fail = false) =>
		readDockerStats(
			[{ Id: id, State: "running" }],
			async (path) => {
				if (path === "/version") return { ApiVersion: "1.57" };
				reads += 1;
				if (reads % 2) return oneShot(100, 500);
				if (fail) throw new Error("refused");
				return oneShot(300, 1_000);
			},
			{},
		);
	expect((await read()).get(id)).toEqual({
		cpu: 80,
		memory: 40,
		memoryBytes: 800,
	});
	// Without a second sample the memory still stands and CPU stays unread.
	expect((await read(true)).get(id)).toEqual({ memory: 40, memoryBytes: 800 });
});

it("does not send stats requests when one-shot is unsupported", async () => {
	const calls: string[] = [];
	const result = await readDockerStats(
		[{ Id: "a".repeat(64), State: "running" }],
		async (path) => {
			calls.push(path);
			return { ApiVersion: "1.41" };
		},
		{},
	);
	expect(result.size).toBe(0);
	expect(calls).toEqual(["/version"]);
});

it("returns partial readings at the fixed deadline without a streaming fallback", async () => {
	vi.useFakeTimers();
	const calls: string[] = [];
	const result = readDockerStats(
		[{ Id: "a".repeat(64), State: "running" }],
		async (path) => {
			calls.push(path);
			if (path === "/version") return { ApiVersion: "1.57" };
			return new Promise(() => {});
		},
		{},
	);
	await vi.advanceTimersByTimeAsync(dockerStatsTimeLimitMs);
	expect((await result).size).toBe(0);
	expect(calls).toEqual([
		"/version",
		`/containers/${"a".repeat(64)}/stats?stream=false&one-shot=true`,
	]);
});
