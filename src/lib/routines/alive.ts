/**
 * Whether the timers behind all automatic checks run. A scheduler that never started cannot say so
 * itself, so this asks its state. The server build loads modules twice, so it is shared.
 */
const key = Symbol.for("ancharr.checksAlive");
type Alive = { at: number; failed?: true };
const shared = globalThis as { [key]?: Alive };

/** The timers tick every minute. */
const silentMs = 5 * 60_000;

export const checksDown = "Automatic checks are not running. Restart Ancharr.";

/** The scheduler is about to start, or has just ticked. */
export function markAlive(): void {
	shared[key] = { at: Date.now() };
}

export function markFailed(): void {
	shared[key] = { at: Date.now(), failed: true };
}

/** Only a production server starts them. Anywhere else nothing is missing. */
export function checksRun(): boolean {
	if (process.env.NODE_ENV !== "production" || process.env.VITEST) return true;
	const state = shared[key];
	return (
		state !== undefined &&
		!state.failed &&
		Math.abs(Date.now() - state.at) < silentMs
	);
}
