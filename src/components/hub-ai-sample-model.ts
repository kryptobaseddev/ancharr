import { sampleProviders } from "#/lib/routines/sample";
import { sampleArchive } from "./hub-data";

/**
 * The example Ask Ancharr conversation: a fixed script over the example hub. Nothing here reads
 * the clock, the network, storage or a model, so every run gives the same conversation.
 */

/** The fixed moment of the example, so a reading has the same age on every run. */
export const SAMPLE_NOW = Date.parse("2026-12-29T16:00:00.000Z");

const { domain: zone = "home.example", hosts = [] } = sampleArchive.inventory;
const services = sampleArchive.inventory.services ?? [];
const jellyfin = services.find(({ id }) => id === "jellyfin");
const named = (category: string) =>
	services.find((service) => service.category === category)?.name ?? category;

/** A reading the example answer rests on, with the time it was taken. */
export interface SampleSource {
	key: string;
	label: string;
	from: string;
	status: string;
	checkedAt: string;
	href: string;
	open: string;
}

export interface SampleRouteAnswers {
	name: string;
	hostId: string;
}

export interface SamplePlan {
	address: string;
	target: string;
	changes: { system: string; change: string }[];
	seenFrom: string;
	/** Approval names this, so it applies to these answers and no others. */
	hash: string;
}

export type SampleCard =
	| { kind: "sources"; sources: SampleSource[] }
	| {
			kind: "form";
			values: SampleRouteAnswers;
			answered: boolean;
			error?: { field: keyof SampleRouteAnswers; message: string };
	  }
	| {
			kind: "plan";
			plan: SamplePlan;
			status: "pending" | "approved" | "declined";
	  };

export type SampleTurn =
	| { id: number; role: "user"; text: string; context?: string }
	| {
			id: number;
			role: "assistant";
			text: string;
			/** Words of the text shown so far. The card follows the last word. */
			shown: number;
			note?: string;
			card?: SampleCard;
	  };

export interface SampleState {
	turns: SampleTurn[];
	/** Private addresses approved in the example. They exist here and nowhere else. */
	routes: { address: string; target: string }[];
}

export type SampleAction =
	/** The page's label goes with the question while the page is attached. */
	| { type: "ask"; text: string; context?: string }
	| { type: "tick" }
	| { type: "finish" }
	| { type: "answer"; turn: number; values: SampleRouteAnswers }
	| { type: "approve"; turn: number; hash: string }
	| { type: "decline"; turn: number }
	| { type: "reset" }
	/** The Hub AI page opens: an empty conversation becomes the whole example. */
	| { type: "open" };

export const initialSampleState: SampleState = {
	turns: [],
	routes: [],
};

export const SAMPLE_QUESTIONS = [
	"Is anything wrong right now?",
	"Give Jellyfin a private address",
] as const;

export const sampleHosts = hosts.map(({ id, name, role }) => ({
	id,
	name,
	role,
}));
export const sampleZone = zone;

/** Storage and downloads as the example hub's own readings report them. */
export function sampleReadings(): SampleSource[] {
	return sampleProviders(sampleArchive, new Date(SAMPLE_NOW)).flatMap(
		({ name, reading }) =>
			(reading?.items ?? []).flatMap((item) => {
				if (item.kind !== "drive" && item.kind !== "transfer") return [];
				const drive = item.kind === "drive";
				const status = item.status.replace(/^./, (first) =>
					first.toUpperCase(),
				);
				return [
					{
						key: item.id,
						label: item.name,
						from: name,
						status: `${status}, ${item.progress}%${drive ? " full" : ""}`,
						checkedAt: reading?.checkedAt ?? "",
						href: drive ? "#devices" : "#downloads",
						open: drive ? "Open Devices" : "Open Downloads",
					},
				];
			}),
	);
}

const wordCount = (text: string) => text.split(" ").length;

/** The part of an answer that has been shown so far. */
export const shownText = (turn: { text: string; shown: number }) =>
	turn.text.split(" ").slice(0, turn.shown).join(" ");

export const turnDone = (turn: { text: string; shown: number }) =>
	turn.shown >= wordCount(turn.text);

/** True while an answer is still appearing. */
export function sampleBusy({ turns }: SampleState): boolean {
	const last = turns.at(-1);
	return last?.role === "assistant" && !turnDone(last);
}

// Not a security hash: it only ties an approval to the exact answers it was shown for.
function planHash(values: SampleRouteAnswers): string {
	let hash = 0x811c9dc5;
	for (const char of JSON.stringify([values.name, values.hostId]))
		hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
	return `sample-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function plan(values: SampleRouteAnswers): SamplePlan {
	const address = `${values.name}.${zone}`;
	const host = hosts.find(({ id }) => id === values.hostId);
	const target = `${host?.name}, port ${jellyfin?.port}`;
	return {
		address,
		target,
		changes: [
			{ system: named("DNS"), change: `Add ${address}` },
			{ system: named("Proxy"), change: `Send it to ${target}` },
		],
		seenFrom: "Home network only",
		hash: planHash(values),
	};
}

/** Addresses that exist in the example or wait for approval in this conversation. */
function taken({ turns, routes }: SampleState): Set<string> {
	return new Set([
		...services.flatMap(({ domain }) => domain ?? []),
		...routes.map(({ address }) => address),
		...turns.flatMap((turn) =>
			turn.role === "assistant" &&
			turn.card?.kind === "plan" &&
			turn.card.status === "pending"
				? [turn.card.plan.address]
				: [],
		),
	]);
}

function check(
	{ name, hostId }: SampleRouteAnswers,
	state: SampleState,
): Extract<SampleCard, { kind: "form" }>["error"] {
	if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name))
		return {
			field: "name",
			message: "Use letters, numbers and hyphens only, for example watch.",
		};
	if (taken(state).has(`${name}.${zone}`))
		return {
			field: "name",
			message: `${name}.${zone} is already taken in this example. Choose another name.`,
		};
	if (!hosts.some(({ id }) => id === hostId))
		return { field: "hostId", message: "Choose where Jellyfin runs." };
	return undefined;
}

type Reply = Pick<
	Extract<SampleTurn, { role: "assistant" }>,
	"text" | "note" | "card"
>;

function reply(question: string): Reply {
	if (question === SAMPLE_QUESTIONS[0]) {
		const sources = sampleReadings();
		const moving = sources.filter(({ href }) => href === "#downloads").length;
		return {
			note: `Checked ${sources.length} example readings`,
			// The same decision the example Overview and Review show.
			text: `One change waits for you in Review: restart plex. Storage is healthy and ${moving} downloads are moving.`,
			card: { kind: "sources", sources },
		};
	}
	if (question === SAMPLE_QUESTIONS[1])
		return {
			text: "I need two things first.",
			card: {
				kind: "form",
				values: { name: "watch", hostId: jellyfin?.host ?? "" },
				answered: false,
			},
		};
	return {
		text: "This example only answers the questions listed below. Nothing you type here is sent anywhere.",
	};
}

/** Shows more words of the answer that is still appearing, if one is. */
function reveal(turns: SampleTurn[], words: number): SampleTurn[] {
	const last = turns.at(-1);
	if (last?.role !== "assistant" || turnDone(last)) return turns;
	const shown = Math.min(last.shown + words, wordCount(last.text));
	return [...turns.slice(0, -1), { ...last, shown }];
}

const say = (turns: SampleTurn[], answer: Reply): SampleTurn[] => [
	...turns,
	{ ...answer, id: turns.length, role: "assistant", shown: 1 },
];

const withCard = (
	turns: SampleTurn[],
	id: number,
	card: SampleCard,
): SampleTurn[] =>
	turns.map((turn) =>
		turn.id === id && turn.role === "assistant" ? { ...turn, card } : turn,
	);

function card<K extends SampleCard["kind"]>(
	{ turns }: SampleState,
	id: number,
	kind: K,
): Extract<SampleCard, { kind: K }> | undefined {
	const turn = turns[id];
	return turn?.role === "assistant" && turn.card?.kind === kind
		? (turn.card as Extract<SampleCard, { kind: K }>)
		: undefined;
}

/** Every change the example can make. It returns new state and touches nothing else. */
export function sampleReducer(
	state: SampleState,
	action: SampleAction,
): SampleState {
	switch (action.type) {
		case "reset":
			return initialSampleState;
		case "open":
			return state.turns.length ? state : openingSampleState;
		case "tick":
		case "finish": {
			const turns = reveal(state.turns, action.type === "tick" ? 1 : Infinity);
			return turns === state.turns ? state : { ...state, turns };
		}
		case "ask": {
			const text = action.text.trim();
			if (!text) return state;
			// Asking never waits: an answer still appearing is shown in full first.
			const turns = reveal(state.turns, Infinity);
			const asked: SampleTurn = {
				id: turns.length,
				role: "user",
				text,
				...(action.context && { context: action.context }),
			};
			return { ...state, turns: say([...turns, asked], reply(text)) };
		}
		case "answer": {
			const form = card(state, action.turn, "form");
			if (!form || form.answered) return state;
			const values = {
				name: action.values.name.trim().toLowerCase(),
				hostId: action.values.hostId,
			};
			const error = check(values, state);
			const turns = withCard(reveal(state.turns, Infinity), action.turn, {
				kind: "form",
				values,
				answered: !error,
				...(error && { error }),
			});
			if (error) return { ...state, turns };
			return {
				...state,
				turns: say(turns, {
					text: "Here is the exact plan. Nothing changes until you approve it.",
					card: { kind: "plan", plan: plan(values), status: "pending" },
				}),
			};
		}
		case "approve":
		case "decline": {
			const review = card(state, action.turn, "plan");
			if (review?.status !== "pending") return state;
			const approved = action.type === "approve";
			if (approved && action.hash !== review.plan.hash) return state;
			const { address, target } = review.plan;
			return {
				...state,
				turns: withCard(state.turns, action.turn, {
					...review,
					status: approved ? "approved" : "declined",
				}),
				routes: approved
					? [...state.routes, { address, target }]
					: state.routes,
			};
		}
	}
}

/**
 * What the example's Hub AI page opens with: a question answered with its sources, a form filled
 * in, and a plan that waits. Made by the reducer, so it shows only what a visitor could reach.
 */
export const openingSampleState: SampleState = [
	{ type: "ask", text: SAMPLE_QUESTIONS[0] },
	{ type: "ask", text: SAMPLE_QUESTIONS[1] },
	{
		type: "answer",
		turn: 3,
		values: { name: "films", hostId: jellyfin?.host ?? "" },
	},
	{ type: "finish" },
].reduce(
	(state, action) => sampleReducer(state, action as SampleAction),
	initialSampleState,
);
