import { inEveryOrganization } from "#/db";
import { ProviderError } from "./provider-fetch.server";
import {
	CHECK_BUSY,
	CHECK_CHANGED,
	claimDueProviders,
	PROVIDER_DISABLED,
	type ProviderRegistryDeps,
	pollProvider,
	recordScheduledResult,
	SCHEDULE_OFF,
} from "./registry.server";

/** How often the runner looks for due providers. */
export const TICK_MS = 60_000;
/** Upper bound on provider checks per tick; the rest wait for later ticks. */
export const MAX_CHECKS_PER_TICK = 2;

const skipped = new Set([
	CHECK_BUSY,
	CHECK_CHANGED,
	SCHEDULE_OFF,
	PROVIDER_DISABLED,
]);

export interface ProviderScheduler {
	start(): void;
	stop(): Promise<void>;
	/** One bounded pass over due providers (exposed for synthetic tests). */
	tick(): Promise<void>;
}

/**
 * Background freshness runner. It only polls providers that have an interval, by
 * default or from an admin, never overlaps its own passes, and uses unref'd timers so it never
 * holds the process open.
 */
export function createProviderScheduler(
	options: {
		deps?: ProviderRegistryDeps;
		tickMs?: number;
		maxPerTick?: number;
		now?: () => number;
	} = {},
): ProviderScheduler {
	const tickMs = options.tickMs ?? TICK_MS;
	const maxPerTick = options.maxPerTick ?? MAX_CHECKS_PER_TICK;
	const now = options.now ?? (() => Date.now());
	let stopped = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<void> | undefined;
	let reported = false;

	async function pass(): Promise<void> {
		for (const id of claimDueProviders(new Date(now()), maxPerTick)) {
			if (stopped) return;
			let outcome: "ok" | "failed" | "skipped";
			try {
				const { reading } = await pollProvider(id, options.deps, "scheduled");
				outcome = reading.ok ? "ok" : "failed";
			} catch (error) {
				if (error instanceof ProviderError && error.status === 404) continue;
				outcome =
					error instanceof ProviderError && skipped.has(error.message)
						? "skipped"
						: "failed";
			}
			recordScheduledResult(id, outcome, new Date(now()));
		}
	}

	function tick(): Promise<void> {
		// Never overlap: a slow pass makes later ticks wait for it.
		running ??= inEveryOrganization(pass)
			.then(() => {
				reported = false;
			})
			// Fixed text only: never log provider values, secrets or raw exceptions.
			.catch(() => {
				if (!reported) {
					reported = true;
					console.error(
						"[ancharr] Automatic provider check pass failed; retrying next tick",
					);
				}
			})
			.finally(() => {
				running = undefined;
			});
		return running;
	}

	function arm(): void {
		if (stopped) return;
		timer = setTimeout(() => {
			timer = undefined;
			void tick().finally(arm);
		}, tickMs);
		timer.unref?.();
	}

	return {
		start() {
			if (!stopped) return;
			stopped = false;
			arm();
		},
		async stop() {
			stopped = true;
			if (timer) clearTimeout(timer);
			timer = undefined;
			await running;
		},
		tick,
	};
}

const singleton = Symbol.for("ancharr.providerScheduler");
type Holder = { [singleton]?: ProviderScheduler };

/** Start the process-wide runner once; repeated calls reuse it. Returns its stop function. */
export function startProviderScheduler(): () => Promise<void> {
	const holder = globalThis as Holder;
	holder[singleton] ??= createProviderScheduler();
	holder[singleton].start();
	return () => holder[singleton]?.stop() ?? Promise.resolve();
}
