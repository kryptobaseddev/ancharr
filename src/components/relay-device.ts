import type { State } from "@kryptobaseddev/relay-ui/contract";
import {
	homeEntityPrefix,
	isHomeEntity,
	type ReadingItem,
} from "#/lib/adapters/providers";

const onOff = ["Off", "On"] as const;
/**
 * The Home Assistant kinds that have a Relay card, and every state a saved
 * reading can hold for them. Any other kind keeps its row.
 */
const kinds = {
	light: { card: "light", states: onOff },
	switch: { card: "toggle", states: onOff },
	fan: { card: "fan", states: onOff },
	lock: {
		card: "lock",
		states: [
			"Locked",
			"Unlocked",
			"Locking",
			"Unlocking",
			"Jammed",
			"Open",
			"Opening",
		],
	},
	cover: { card: "slider", states: ["Open", "Closed", "Opening", "Closing"] },
	climate: {
		card: "thermostat",
		states: ["Off", "Heat", "Cool", "Heat cool", "Auto", "Dry", "Fan only"],
	},
} as const;
type Domain = keyof typeof kinds;
const isDomain = (value: string): value is Domain =>
	Object.hasOwn(kinds, value);

export type RelayDevice = {
	/** ID of the Relay card for this kind. */
	card: (typeof kinds)[Domain]["card"];
	name: string;
	/** What the reading says, or "Unknown". */
	state: string;
	/**
	 * What the reading gives Relay's own card, gaps included. Without it that card
	 * would say less than the reading, or something else, so `state` is shown alone.
	 */
	values?: State;
	/** Fields of that card for what the reading says the device does not have. */
	without: string[];
	/** The temperatures a thermostat can be set to. */
	scale?: { min: number; max: number };
	/** The mode of a thermostat whose state is a temperature. */
	aside?: string;
	/** What else a thermostat without Relay's own card has to say. */
	facts?: string[];
	/** Whether the state is one that stands out: on, open, unlocked, a temperature. */
	active: boolean;
};

const quiet = ["Off", "Locked", "Closed", "Not reachable", "Unknown"];

/** What a reading says is missing, by the field of Relay's card. */
const lacking: Record<string, string> = {
	dimmer: "brightness",
	color: "color",
	speed: "speed",
	direction: "direction",
	"wanted temperature": "target",
	fan: "fan",
};

const degrees = (text = "") =>
	/^-?\d+(\.\d+)?°$/.test(text) ? Number.parseFloat(text) : undefined;

/** A thermostat, from the values saved beside its state. Without them the state stands alone. */
function thermostat(
	labels: Record<string, string>,
): Partial<
	Pick<RelayDevice, "state" | "values" | "scale" | "aside" | "facts">
> {
	const { mode, wanted, range } = labels;
	if (!mode) return {};
	const pair = (text = "") => {
		const [low, high] = text.split(" to ").map(degrees);
		return low !== undefined && high !== undefined && low <= high
			? { min: low, max: high }
			: undefined;
	};
	const current = degrees(labels.measured);
	// Relay's card has one wanted temperature, and a device with two is about both.
	if (pair(wanted))
		return {
			state: wanted,
			aside: mode,
			facts: current === undefined ? [] : [`Measured ${labels.measured}`],
		};
	const target = degrees(wanted);
	const limits = pair(range);
	const scale = limits && limits.min < limits.max ? limits : undefined;
	// Relay draws the wanted temperature on a scale, and none may be made up.
	if (target !== undefined && !scale)
		return { aside: mode, facts: [`Wanted ${wanted}`] };
	return {
		values: {
			mode,
			...(target !== undefined && { target }),
			...(current !== undefined && { current }),
		},
		...(scale && { scale }),
	};
}

/**
 * The reading in the fields of Relay's own card. A cover is saved as open or closed, but
 * that card has only a percentage.
 */
function relayValues(
	domain: Domain,
	state: string,
	{ color, speed, direction }: Record<string, string>,
): State | undefined {
	if (state === "Unknown") return {};
	if (domain === "cover" || domain === "climate") return;
	if (domain === "lock")
		return state === "Locked"
			? { locked: true }
			: state === "Unlocked"
				? { locked: false }
				: undefined;
	const turning = domain === "fan" &&
		(direction === "Forward" || direction === "Reverse") && { direction };
	if (state === "Off") return { on: false, ...turning };
	const lit = {
		on: true,
		...turning,
		...(domain === "light" && /^#[0-9a-f]{6}$/.test(color ?? "") && { color }),
		...(domain === "fan" && /^\d{1,3}%$/.test(speed ?? "") && { speed }),
	};
	if (state === "On") return lit;
	const brightness = Number.parseInt(state, 10);
	return brightness > 0 ? { ...lit, brightness } : undefined;
}

/** A saved Home Assistant reading as a card, or nothing when the kind has no safe match. */
export function relayDevice(
	item: Pick<ReadingItem, "id" | "name" | "detail" | "labels">,
): RelayDevice | undefined {
	const labels = item.labels ?? {};
	const domain = labels.domain ?? "";
	if (!isHomeEntity(item) || !isDomain(domain)) return;
	const { card, states } = kinds[domain];
	const detail = item.detail ?? "";
	const readable =
		(domain === "light" && /^(\d{1,2}|100)%$/.test(detail)) ||
		detail === "Not reachable" ||
		(states as readonly string[]).includes(detail) ||
		(domain === "climate" && degrees(detail) !== undefined);
	const state = readable ? detail : "Unknown";
	const values = relayValues(domain, state, labels);
	const own = domain === "climate" && state !== "Not reachable";
	const facts = own ? thermostat(labels) : {};
	return {
		card,
		name: item.name,
		state,
		...(values && { values }),
		...facts,
		without: [
			...(labels.without ?? "")
				.split(", ")
				.flatMap((name) => lacking[name] ?? []),
			// A white lamp has no colour to show just now.
			...(domain === "light" && labels.light === "White" ? ["color"] : []),
			// Home Assistant reports a lock's battery as another device, never here.
			...(domain === "lock" ? ["battery"] : []),
			// Its switches have no numbered channel either.
			...(domain === "switch" ? ["channel"] : []),
		],
		active: !quiet.includes((own && labels.mode) || state),
	};
}

/** How the widget IDs of one connection's devices begin. */
export const widgetPrefix = (providerId: string) =>
	`smart-device:${providerId}:`;

/** The lasting widget ID of one device, or nothing when it is too long for a saved layout. */
export function deviceWidgetId(providerId: string, itemId: string) {
	const id = `${widgetPrefix(providerId)}${itemId.slice(homeEntityPrefix.length)}`;
	return id.length <= 160 ? id : undefined;
}

/** A pinned device that the current reading does not have. Its state is not known. */
export function missingDevice(
	providerId: string,
	widgetId: string,
): RelayDevice | undefined {
	const prefix = widgetPrefix(providerId);
	if (!widgetId.startsWith(prefix)) return;
	const entity = widgetId.slice(prefix.length);
	return relayDevice({
		id: `${homeEntityPrefix}${entity}`,
		name: entity,
		labels: { domain: entity.slice(0, entity.indexOf(".")) },
	});
}
