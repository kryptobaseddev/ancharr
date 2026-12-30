import {
	HubCard,
	lookup,
	type Reading,
	RelayRoot,
	reduce,
	requestId,
	type Size,
	type Spec,
	type State,
} from "@kryptobaseddev/relay-ui";
import { MemoryTransport } from "@kryptobaseddev/relay-ui/testing";
import {
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import "@kryptobaseddev/relay-ui/styles.css";
import "./relay-cards.css";
import type { RelayDevice } from "./relay-device";
import type { SampleId } from "./relay-sample";

/** Relay's own colour names, so that the colours follow Ancharr's tokens. */
const accents: Record<RelayDevice["card"], string> = {
	light: "var(--relay-gold)",
	toggle: "var(--relay-green)",
	fan: "var(--ancharr-blue)",
	lock: "var(--relay-gold)",
	slider: "var(--ancharr-blue)",
	thermostat: "var(--ancharr-purple)",
};

/** Relay's padlock is closed. What is not known to be locked must not look so. */
const lockIcons: Record<string, string> = {
	Open: "unlock",
	Opening: "unlock",
	Unlocking: "unlock",
	Jammed: "alert",
};

export type DeviceCardProps = {
	device: RelayDevice;
	/** The kind in words, such as "Light". */
	kind: string;
	/** How old the reading is, with the room beside it. */
	reading: Reading;
	room?: string;
	/** The name of its home, when there is more than one. */
	home?: string;
	source: string;
	size: Size;
	onDetails: () => void;
};

/** The width of a card in whole pixels, or 0 while it is not known. */
function useWidth(box: RefObject<HTMLElement | null>) {
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		const node = box.current;
		if (!node || typeof ResizeObserver === "undefined") return;
		const measure = () => setWidth(Math.round(node.clientWidth));
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [box]);
	return width;
}

/** As many notes as the line under the card has room for; the last ones go first. */
function useFittingNotes(
	box: RefObject<HTMLElement | null>,
	notes: string[],
	look: string,
) {
	const key = [look, ...notes].join("\n");
	const [cut, setCut] = useState({ key, count: 0 });
	const count = cut.key === key ? cut.count : 0;
	// Relay can give the line its new width after this render, so its own changes are measured too.
	const [, measureAgain] = useState(0);
	useLayoutEffect(() => {
		const line = key && box.current?.querySelector(".reading");
		if (!line || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => measureAgain((n) => n + 1));
		observer.observe(line);
		return () => observer.disconnect();
	}, [box, key]);
	useLayoutEffect(() => {
		const line = box.current?.querySelector(".reading");
		if (
			line &&
			line.scrollHeight > line.clientHeight + 1 &&
			count < notes.length
		)
			setCut({ key, count: count + 1 });
	});
	return notes.slice(0, notes.length - count).join(" · ");
}

/** As narrow as a quarter of a small desktop. */
const isNarrow = (width: number) => width > 0 && width < 200;

/** The taller sizes have wider margins and two columns, for which a narrow card has no room. */
const fittingSize = (size: Size, width: number): Size =>
	size !== "Small" && isNarrow(width) ? "Compact" : size;

/** One device from a saved reading. It only shows: Ancharr has no command for it. */
export function DeviceCard({
	device,
	kind,
	reading,
	room,
	home,
	source,
	size: chosen,
	onDetails,
}: DeviceCardProps) {
	const { card, name, active, without, scale } = device;
	const box = useRef<HTMLDivElement>(null);
	const width = useWidth(box);
	// Beside its value a thermostat has a second line, for which a narrow card needs height.
	const size =
		card === "thermostat" && chosen === "Small" && isNarrow(width)
			? "Compact"
			: fittingSize(chosen, width);
	const small = size === "Small";
	// Relay's own short thermostats have no place for the measured temperature.
	const brief =
		card === "thermostat" &&
		(small || size === "Compact") &&
		device.values?.current !== undefined &&
		device.values;
	const values = brief ? undefined : device.values;
	const wanted = brief && brief.target !== undefined && `${brief.target}°`;
	const state = brief ? wanted || String(brief.mode) : device.state;
	const aside = wanted && brief ? String(brief.mode) : device.aside;
	const more = brief ? [`Measured ${brief.current}°`] : (device.facts ?? []);
	const common = {
		...lookup[card],
		id: `ancharr-${card}`,
		label: name,
		title: `${kind}, read only`,
		accent: active ? accents[card] : "var(--relay-dim)",
	};
	const place = room ?? source;
	const facts: State =
		card === "toggle"
			? { location: place, type: kind }
			: card === "lock"
				? { area: place }
				: card === "slider"
					? { location: place, kind }
					: {};
	const base = lookup[card].fields;
	const fields = Object.fromEntries(
		Object.entries({
			...base,
			// Home Assistant does not say whether these are °C or °F.
			...(card === "thermostat" && {
				target: { ...base.target, ...scale, unit: "°" },
				current: { ...base.current, unit: "°" },
			}),
			// Home Assistant has a percentage where Relay's own fan has three steps.
			...(card === "fan" && {
				speed: { initial: "100%", help: "Fan speed" },
			}),
		}).filter(([field]) => !without.includes(field)),
	);
	const note = useFittingNotes(
		box,
		// Why nothing is known matters more than where.
		(reading.status === "unknown"
			? [reading.note, home]
			: [home, reading.note]
		).filter((text) => text !== undefined),
		`${size} ${width}`,
	);
	const word = <strong>{state}</strong>;
	const spec: Spec = values
		? { ...common, layout: card, fields }
		: {
				...common,
				...(card === "lock" && { icon: lockIcons[state] ?? "more" }),
				fields: { state: { initial: "Unknown", help: "Last saved state" } },
				render: () => ({
					glance: (
						<div className="relay-word">
							{word}
							{(aside || more.length > 0) && (
								<small>{[aside, ...more].filter(Boolean).join(" · ")}</small>
							)}
						</div>
					),
					main: (
						<>
							<div className="relay-word">
								{word}
								{aside && <small>{aside}</small>}
							</div>
							{more.map((fact) => (
								<small key={fact}>{fact}</small>
							))}
						</>
					),
					extra: (
						<small>
							{kind} · {source}
						</small>
					),
				}),
			};
	return (
		// The age of a reading is never cut off, so a short widget grows to show it.
		<div ref={box} className="h-full min-w-0" data-urgent>
			<RelayRoot className="ancharr-relay">
				<HubCard
					readOnly
					fill
					spec={spec}
					size={size}
					state={values ? { ...facts, ...values } : { state }}
					reading={{ ...reading, note }}
					details={{ label: "Details", open: onDetails }}
					send={() => undefined}
				/>
			</RelayRoot>
		</div>
	);
}

const sampleSpecs: Record<SampleId, Spec> = {
	lamps: { ...lookup.light, label: "Sample lamps" },
	shades: {
		...lookup.slider,
		label: "Sample shades",
		accent: accents.slider,
	},
	thermostat: {
		...lookup.thermostat,
		label: "Sample thermostat",
		accent: accents.thermostat,
	},
};

/**
 * A working card for the sample. Its commands go to Relay's in-memory
 * transport and end there. The page keeps the state, so a scene moves it too.
 */
export function SampleCard({
	id,
	state,
	size,
	onState,
}: {
	id: SampleId;
	state: State;
	size: Size;
	/** Must keep its identity between renders. */
	onState: (id: SampleId, state: State) => void;
}) {
	const spec = sampleSpecs[id];
	const [transport] = useState(
		() =>
			new MemoryTransport({ [id]: state }, (_id, old, action, args) =>
				reduce(spec, old, action, args),
			),
	);
	const [shown, setShown] = useState(state);
	const box = useRef<HTMLDivElement>(null);
	const width = useWidth(box);
	useEffect(
		() =>
			transport.subscribe(id, (next) => {
				setShown(next.state);
				onState(id, next.state);
			}),
		[transport, id, onState],
	);
	useEffect(() => {
		const known = transport.peek(id).state;
		if (Object.keys(state).some((key) => state[key] !== known[key]))
			transport.push(id, state);
	}, [transport, id, state]);
	return (
		<div ref={box} className="h-full min-w-0">
			<RelayRoot className="ancharr-relay">
				<HubCard
					fill
					spec={spec}
					size={fittingSize(size, width)}
					state={shown}
					send={(action, args) => {
						void transport.send(id, {
							action,
							args,
							expectedRevision: transport.peek(id).revision,
							requestId: requestId(),
						});
					}}
				/>
			</RelayRoot>
		</div>
	);
}
