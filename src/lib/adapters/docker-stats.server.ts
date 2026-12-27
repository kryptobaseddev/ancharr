import type { ProviderRequest } from "./provider-fetch.server";

export const dockerStatsContainerCap = 20;
export const dockerStatsConcurrency = 2;
export const dockerStatsTimeLimitMs = 8_000;
/** The shortest time between the two samples that CPU use is worked out from. */
export const dockerStatsSampleGapMs = 1_000;

export interface DockerStats {
	cpu?: number;
	memory?: number;
	memoryBytes?: number;
}

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const text = (value: unknown): string =>
	typeof value === "string" ? value : "";
const counter = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;

/** Docker's counter deltas and cgroup-specific cache adjustment; unusable fields stay unknown. */
export function dockerStatsValues(value: unknown): DockerStats {
	const body = record(value);
	const current = record(body.cpu_stats);
	const previous = record(body.precpu_stats);
	const currentTotal = counter(record(current.cpu_usage).total_usage);
	const previousTotal = counter(record(previous.cpu_usage).total_usage);
	const currentSystem = counter(current.system_cpu_usage);
	const previousSystem = counter(previous.system_cpu_usage);
	const reportedCpus = counter(current.online_cpus);
	const perCpu = record(current.cpu_usage).percpu_usage;
	const cpus =
		reportedCpus && Number.isInteger(reportedCpus)
			? reportedCpus
			: Array.isArray(perCpu) && perCpu.length > 0
				? perCpu.length
				: undefined;
	const result: DockerStats = {};
	if (
		currentTotal !== undefined &&
		previousTotal !== undefined &&
		currentSystem !== undefined &&
		previousSystem !== undefined &&
		cpus &&
		currentTotal >= previousTotal &&
		currentSystem > previousSystem
	) {
		const cpu =
			((currentTotal - previousTotal) / (currentSystem - previousSystem)) *
			cpus *
			100;
		if (Number.isFinite(cpu) && cpu >= 0 && cpu <= cpus * 100) result.cpu = cpu;
	}

	const memory = record(body.memory_stats);
	const usage = counter(memory.usage);
	const limit = counter(memory.limit);
	const memoryCounters = record(memory.stats);
	const v1Cache = counter(memoryCounters.total_inactive_file);
	const v2Cache = counter(memoryCounters.inactive_file);
	const cache = v1Cache ?? v2Cache;
	if (
		usage !== undefined &&
		limit !== undefined &&
		limit > 0 &&
		cache !== undefined &&
		cache <= usage &&
		usage - cache <= limit
	) {
		result.memoryBytes = usage - cache;
		result.memory = ((usage - cache) / limit) * 100;
	}
	return result;
}

const supportsOneShot = (version: string) => {
	const match = /^(\d+)\.(\d+)$/.exec(version);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 1 || (major === 1 && minor >= 42);
};

/**
 * One-shot stats for a bounded set of running containers, never a streaming fallback. A one-shot
 * answer has no previous sample, so each container is read twice and CPU is the change in between.
 */
export async function readDockerStats(
	containers: Record<string, unknown>[],
	request: ProviderRequest,
	auth: RequestInit,
): Promise<Map<string, DockerStats>> {
	const ids = containers
		.filter(
			(container) =>
				text(container.State) === "running" &&
				/^[0-9a-f]{12,64}$/i.test(text(container.Id)),
		)
		.slice(0, dockerStatsContainerCap)
		.map((container) => text(container.Id));
	const values = new Map<string, DockerStats>();
	if (!ids.length) return values;

	const controller = new AbortController();
	const signal = controller.signal;
	const readEach = async (
		wanted: string[],
		use: (id: string, body: Record<string, unknown>) => void,
	) => {
		let next = 0;
		await Promise.all(
			Array.from({ length: dockerStatsConcurrency }, async () => {
				while (next < wanted.length && !signal.aborted) {
					const id = wanted[next++];
					try {
						const body = record(
							await request(
								`/containers/${id}/stats?stream=false&one-shot=true`,
								{ ...auth, signal },
							),
						);
						// An answer after the deadline is not part of this reading.
						if (!signal.aborted) use(id, body);
					} catch {
						// A missing, refused, timed out or malformed reading stays not read.
					}
				}
			}),
		);
	};
	const readAll = async () => {
		let version: unknown;
		try {
			version = await request("/version", { ...auth, signal });
		} catch {
			return;
		}
		if (!supportsOneShot(text(record(version).ApiVersion))) return;
		const started = Date.now();
		const first = new Map<string, unknown>();
		await readEach(ids, (id, body) => {
			first.set(id, body.cpu_stats);
			values.set(id, dockerStatsValues({ ...body, precpu_stats: undefined }));
		});
		const wait = dockerStatsSampleGapMs - (Date.now() - started);
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		await readEach([...first.keys()], (id, body) => {
			values.set(
				id,
				dockerStatsValues({ ...body, precpu_stats: first.get(id) }),
			);
		});
	};

	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve();
		}, dockerStatsTimeLimitMs);
		timer.unref?.();
	});
	try {
		await Promise.race([readAll(), deadline]);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
	return new Map(values);
}
