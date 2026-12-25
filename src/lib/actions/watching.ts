/** One change of Ancharr's own state, as it is and as it would be. */
export type Change =
	| {
			kind: "connection";
			before: ConnectionState | null;
			after: ConnectionState;
			/** What else goes by a name: other connections, and services at other addresses. */
			taken: readonly string[];
	  }
	| { kind: "interval"; before: number | null; after: number | null }
	| {
			kind: "notifications";
			before: readonly BrowserEvents[];
			after: readonly BrowserEvents[];
	  }
	| { kind: "guide"; before: GuideState; after: GuideState }
	| { kind: "routine"; before: RoutineState; after: RoutineState }
	| { kind: "check"; before: object | null; after: object }
	| { kind: "record"; before: object | null; after: object };

interface ConnectionState {
	driver: string;
	name: string;
	baseUrl: string;
}
export interface BrowserEvents {
	id: string;
	events: readonly string[];
}
interface GuideState {
	enabled: boolean;
	outcome: string | null;
}
interface RoutineState {
	enabled: boolean;
	intervalMinutes: number;
}

/** What a recorded device or service is found and judged by. The rest only describes it. */
const located = [
	"ip",
	"aliasIps",
	"port",
	"url",
	"domain",
	"probe",
	"host",
	"container",
	"status",
	"statusNote",
];

const plain = (name: string) => name.trim().toLowerCase();
const differs = (a: unknown, b: unknown) =>
	JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
const field = (record: object, name: string): unknown =>
	Reflect.get(record, name);

function slower(before: number | null, after: number | null) {
	return before !== null && (after === null || after > before);
}

/**
 * Whether a change waits for the owner although it only touches Ancharr's own state: it makes
 * Ancharr watch less, or look somewhere else. Compared with what is in force now, never with a
 * default, and decided from the values alone. The one rule for chat, setup and replayed jobs.
 */
export function needsOwner(change: Change): boolean {
	switch (change.kind) {
		case "connection": {
			const { before, after, taken } = change;
			return (
				(before !== null &&
					(before.baseUrl !== after.baseUrl ||
						before.driver !== after.driver)) ||
				(before?.name !== after.name &&
					taken.some((name) => plain(name) === plain(after.name)))
			);
		}
		case "interval":
			return slower(change.before, change.after);
		case "notifications": {
			const after = new Map(change.after.map(({ id, events }) => [id, events]));
			return change.before.some(({ id, events }) =>
				events.some((event) => !after.get(id)?.includes(event)),
			);
		}
		case "guide":
			return (
				(change.before.enabled && !change.after.enabled) ||
				(change.after.outcome !== null &&
					change.after.outcome !== change.before.outcome)
			);
		case "routine":
			return (
				(change.before.enabled && !change.after.enabled) ||
				slower(change.before.intervalMinutes, change.after.intervalMinutes)
			);
		case "check": {
			const { before, after } = change;
			return (
				before !== null &&
				[...new Set([...Object.keys(before), ...Object.keys(after)])].some(
					(name) =>
						name !== "title" &&
						differs(field(before, name), field(after, name)),
				)
			);
		}
		case "record": {
			const { before, after } = change;
			return (
				before !== null &&
				located.some((name) => differs(field(before, name), field(after, name)))
			);
		}
	}
}
