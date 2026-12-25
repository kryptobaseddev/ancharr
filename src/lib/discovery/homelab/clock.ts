// A virtual clock for the homelab gate. Timers, Date.now and AbortSignal.timeout run on
// virtual time, so a timeout on an absent address costs no real time. Real loopback I/O
// still runs: virtual time only moves when every request in flight is waiting on a virtual
// timer (an absent host, a hung or dripping server), never while bytes are on their way.

type Callback = (...args: unknown[]) => void;

interface VirtualTimer {
	id: number;
	due: number;
	order: number;
	callback: Callback;
	args: unknown[];
	interval: number | null;
}

/** What the simulated network reports to the clock. */
export interface ClockHooks {
	/** Real I/O started; call the returned function when it settles. */
	busy(): () => void;
	/** A server is waiting on virtual time; call the returned function when it stops. */
	park(): () => void;
}

const noop = (): void => undefined;
const idle: ClockHooks = { busy: () => noop, park: () => noop };
let current: ClockHooks = idle;

/** The installed clock's hooks (no-ops when none is installed). */
export function clockHooks(): ClockHooks {
	return current;
}

/** Track a real operation for the clock until it settles. */
export function whileBusy<T>(work: Promise<T>): Promise<T> {
	const done = current.busy();
	return work.finally(done);
}

/** Handle returned by the virtual setTimeout, shaped like Node's Timeout. */
class Handle {
	constructor(
		readonly id: number,
		private readonly clock: VirtualClock,
	) {}
	ref(): this {
		return this;
	}
	unref(): this {
		return this;
	}
	hasRef(): boolean {
		return true;
	}
	refresh(): this {
		this.clock.refresh(this.id);
		return this;
	}
	[Symbol.toPrimitive](): number {
		return this.id;
	}
}

export class VirtualClock implements ClockHooks {
	private now = 0;
	private origin = 0;
	private nextId = 1;
	private order = 0;
	private readonly timers = new Map<number, VirtualTimer>();
	private inFlight = 0;
	private parked = 0;
	private lastActivity = 0;
	private driver: ReturnType<typeof setInterval> | null = null;
	private saved: {
		setTimeout: typeof setTimeout;
		clearTimeout: typeof clearTimeout;
		setInterval: typeof setInterval;
		clearInterval: typeof clearInterval;
		dateNow: typeof Date.now;
		abortTimeout: typeof AbortSignal.timeout;
	} | null = null;
	/** Real milliseconds spent with in-flight work that never settled or parked. */
	stalls = 0;

	/**
	 * @param quietMs Real milliseconds without I/O activity before virtual time may move.
	 * @param stallMs Real milliseconds after which time moves anyway (a hung real request).
	 */
	constructor(
		private readonly quietMs = 1,
		private readonly stallMs = 5000,
		/** Timers due this close after the next one fire with it (virtual ms). */
		private readonly coalesceMs = 25,
	) {}

	/** The real wall clock, while installed or not. */
	realNow(): number {
		return (this.saved?.dateNow ?? Date.now).call(Date);
	}

	/** Virtual milliseconds since install. */
	elapsed(): number {
		return this.now;
	}

	busy(): () => void {
		this.inFlight += 1;
		this.touch();
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.inFlight -= 1;
			this.touch();
		};
	}

	park(): () => void {
		this.parked += 1;
		this.touch();
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.parked -= 1;
			this.touch();
		};
	}

	private touch(): void {
		this.lastActivity = this.saved ? this.saved.dateNow.call(Date) : 0;
	}

	refresh(id: number): void {
		const timer = this.timers.get(id);
		if (timer) {
			timer.due = this.now + (timer.interval ?? 0);
			timer.order = this.order++;
		}
	}

	private add(
		callback: Callback,
		delay: unknown,
		args: unknown[],
		repeat: boolean,
	): Handle {
		const ms = Math.max(0, Number(delay) || 0);
		const id = this.nextId++;
		this.timers.set(id, {
			id,
			due: this.now + ms,
			order: this.order++,
			callback,
			args,
			interval: repeat ? Math.max(1, ms) : null,
		});
		return new Handle(id, this);
	}

	private clear(handle: unknown): void {
		if (handle === undefined || handle === null) return;
		this.timers.delete(Number(handle));
	}

	install(): void {
		if (this.saved) return;
		this.saved = {
			setTimeout: globalThis.setTimeout,
			clearTimeout: globalThis.clearTimeout,
			setInterval: globalThis.setInterval,
			clearInterval: globalThis.clearInterval,
			dateNow: Date.now,
			abortTimeout: AbortSignal.timeout,
		};
		const saved = this.saved;
		this.origin = saved.dateNow.call(Date);
		this.touch();
		const g = globalThis as unknown as Record<string, unknown>;
		g.setTimeout = (callback: Callback, delay?: number, ...args: unknown[]) =>
			this.add(callback, delay, args, false);
		g.setInterval = (callback: Callback, delay?: number, ...args: unknown[]) =>
			this.add(callback, delay, args, true);
		g.clearTimeout = (handle: unknown) => this.clear(handle);
		g.clearInterval = (handle: unknown) => this.clear(handle);
		Date.now = () => this.origin + this.now;
		AbortSignal.timeout = (ms: number): AbortSignal => {
			const controller = new AbortController();
			this.add(
				() =>
					controller.abort(
						new DOMException("The operation timed out.", "TimeoutError"),
					),
				ms,
				[],
				false,
			);
			return controller.signal;
		};
		current = this;
		this.driver = saved.setInterval.call(globalThis, () => this.tick(), 1);
	}

	uninstall(): void {
		const saved = this.saved;
		if (!saved) return;
		if (this.driver) saved.clearInterval.call(globalThis, this.driver);
		const g = globalThis as unknown as Record<string, unknown>;
		g.setTimeout = saved.setTimeout;
		g.clearTimeout = saved.clearTimeout;
		g.setInterval = saved.setInterval;
		g.clearInterval = saved.clearInterval;
		Date.now = saved.dateNow;
		AbortSignal.timeout = saved.abortTimeout;
		current = idle;
		this.saved = null;
		this.timers.clear();
	}

	/** Fire the earliest due batch when nothing real is in progress. */
	private tick(): void {
		if (!this.saved || this.timers.size === 0) return;
		const real = this.saved.dateNow.call(Date);
		const quiet = real - this.lastActivity;
		const waiting = this.inFlight <= this.parked;
		if (!(waiting && quiet >= this.quietMs) && quiet < this.stallMs) return;
		if (!waiting) this.stalls += 1;
		let next: VirtualTimer | null = null;
		for (const timer of this.timers.values())
			if (
				!next ||
				timer.due < next.due ||
				(timer.due === next.due && timer.order < next.order)
			)
				next = timer;
		if (!next) return;
		this.now = Math.max(this.now, next.due);
		const horizon = this.now + this.coalesceMs;
		const due = [...this.timers.values()]
			.filter((timer) => timer.due <= horizon)
			.sort((a, b) => a.due - b.due || a.order - b.order);
		for (const timer of due) {
			if (!this.timers.has(timer.id)) continue;
			this.now = Math.max(this.now, timer.due);
			if (timer.interval === null) this.timers.delete(timer.id);
			else {
				timer.due = this.now + timer.interval;
				timer.order = this.order++;
			}
			try {
				timer.callback(...timer.args);
			} catch (error) {
				queueMicrotask(() => {
					throw error;
				});
			}
		}
		this.touch();
	}
}
