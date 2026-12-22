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
	let running: Promise<void> | undefined;
	let reported = false;

	function tick(): Promise<void> {
		running ??= runRoutines("due", "scheduled", options.now?.())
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

const singleton = Symbol.for("ancharr.routineScheduler");
type Holder = { [singleton]?: RoutineScheduler };

export function startRoutineScheduler(): () => Promise<void> {
	const holder = globalThis as Holder;
	holder[singleton] ??= createRoutineScheduler();
	holder[singleton].start();
	return () => holder[singleton]?.stop() ?? Promise.resolve();
}
