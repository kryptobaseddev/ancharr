import { inEveryOrganization } from "#/db";
import { markAlive } from "./alive";
import { runRoutines } from "./engine.server";

/** How often the runner looks for due routines. Routines are local and cheap. */
export const ROUTINE_TICK_MS = 60_000;

export interface RoutineScheduler {
	start(): void;
	stop(): Promise<void>;
	tick(): Promise<void>;
}

/** Runs due routines on their cadence. Unref'd timers never hold the process open. */
export function createRoutineScheduler(
	options: { tickMs?: number; now?: () => Date } = {},
): RoutineScheduler {
	const tickMs = options.tickMs ?? ROUTINE_TICK_MS;
	let stopped = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let watchdog: ReturnType<typeof setInterval> | undefined;
	let running: Promise<void> | undefined;
	let reported = false;

	function tick(): Promise<void> {
		running ??= inEveryOrganization(() =>
			runRoutines("due", "scheduled", options.now?.()),
		)
			.then(() => {
				reported = false;
			})
			// Fixed text only: never log findings, readings or raw exceptions.
			.catch(() => {
				if (!reported) {
					reported = true;
					console.error("[ancharr] Routine pass failed; retrying next tick");
				}
			})
			.finally(() => {
				running = undefined;
			});
		return running;
	}

	/** On its own timer: a routine pass that hangs must not silence the watch over devices. */
	async function watch(): Promise<void> {
		const { sayStalled, startQuietJob } = await import(
			"#/lib/curator/runner.server"
		);
		markAlive();
		const now = options.now?.() ?? new Date();
		await inEveryOrganization(async () => {
			try {
				startQuietJob(now);
			} finally {
				await sayStalled(now);
			}
		});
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
			watchdog = setInterval(() => {
				watch().catch(() => {
					console.error("[ancharr] The watch over devices could not run");
				});
			}, tickMs);
			watchdog.unref?.();
		},
		async stop() {
			stopped = true;
			if (timer) clearTimeout(timer);
			clearInterval(watchdog);
			timer = undefined;
			await running;
			await (await import("#/lib/curator/runner.server")).stopCurator();
		},
		tick,
	};
}

const singleton = Symbol.for("ancharr.routineScheduler");
type Holder = { [singleton]?: RoutineScheduler };

export function startRoutineScheduler(): () => Promise<void> {
	const holder = globalThis as Holder;
	holder[singleton] ??= createRoutineScheduler();
	holder[singleton].start();
	return () => holder[singleton]?.stop() ?? Promise.resolve();
}
