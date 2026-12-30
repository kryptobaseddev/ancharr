import type { Reading } from "@kryptobaseddev/relay-ui";
import type { Size, State } from "@kryptobaseddev/relay-ui/contract";
import { useSelector } from "@tanstack/react-store";
import { type ComponentType, lazy, Suspense } from "react";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { relativeTime } from "./briefing";
import { clockSkewMs, connectionHealth } from "./connection-health";
import type { Fields, Inspect } from "./hub-panels";
import { lazyScreen, SuspenseBoundary } from "./lazy-screen";
import type { DeviceCardProps } from "./relay-cards";
import {
	deviceWidgetId,
	missingDevice,
	type RelayDevice,
	relayDevice,
} from "./relay-device";
import type { SampleHome, SampleId } from "./relay-sample";
import { useOptionalWidgetLayout, type WidgetDefinition } from "./widget-grid";
import {
	chosenSize,
	type WidgetHeight,
	type WidgetLayoutDefinition,
	type WidgetScreen,
	type WidgetSize,
} from "./widget-layout";

/** One reading as a row, with a button for all its fields. */
export function ReadingRow({
	name,
	text,
	onDetails,
}: {
	name: string;
	text: string;
	onDetails: () => void;
}) {
	return (
		<button
			type="button"
			className="hub-row min-h-14 w-full justify-between gap-3 py-3"
			aria-label={`Inspect ${name} reading`}
			onClick={onDetails}
		>
			<span className="min-w-0 text-left">
				<strong className="block">{name}</strong>
				<span className="hub-caption block">{text}</span>
			</span>
			<span className="hub-caption shrink-0">Details</span>
		</button>
	);
}

/** The words Relay puts on a card, for a row. */
const readingWords = ({ status, at, note }: Reading) =>
	[
		status === "current"
			? `Checked ${at}`
			: [status === "stale" ? "Out of date" : "Unconfirmed", at]
					.filter(Boolean)
					.join(" · "),
		note,
	]
		.filter(Boolean)
		.join(" · ");

/** The same facts while Relay loads, and for good when it cannot be loaded. */
function DeviceRow({ device, kind, reading, onDetails }: DeviceCardProps) {
	return (
		<div className="hub-card">
			<ReadingRow
				name={device.name}
				text={[
					kind,
					device.state,
					device.aside,
					...(device.facts ?? []),
					readingWords(reading),
				]
					.filter(Boolean)
					.join(" · ")}
				onDetails={onDetails}
			/>
		</div>
	);
}

// Relay is only asked for when a card is on the page.
const DeviceCard = lazy(
	(): Promise<{ default: ComponentType<DeviceCardProps> }> =>
		import("./relay-cards").then(
			({ DeviceCard }) => ({ default: DeviceCard }),
			() => ({ default: DeviceRow }),
		),
);
const SampleCard = lazyScreen(async () => ({
	default: (await import("./relay-cards")).SampleCard,
}));

/** Relay's four sizes: the height somebody chose, or else the width. */
export function relaySize(width: WidgetSize, height?: WidgetHeight): Size {
	if (height)
		return ({ 1: "Small", 2: "Compact", 3: "Large" } as const)[height];
	return ({ 1: "Small", 2: "Compact", 3: "Medium", 4: "Large" } as const)[
		width
	];
}

type CardPlace = {
	screen: WidgetScreen;
	widget: Pick<WidgetLayoutDefinition, "id" | "ownPinnedSize"> & {
		defaultSize: WidgetSize;
	};
};

function useRelaySize({ screen, widget }: CardPlace): Size {
	const layout = useOptionalWidgetLayout();
	if (!layout) throw new Error("Relay cards require a WidgetLayoutProvider");
	return useSelector(layout.store, (saved) => {
		const { size, height } = chosenSize(saved, screen, widget);
		return relaySize(size ?? widget.defaultSize, height);
	});
}

function DeviceWidget({
	screen,
	widget,
	...card
}: Omit<DeviceCardProps, "size"> & CardPlace) {
	const size = useRelaySize({ screen, widget });
	return (
		<Suspense fallback={<DeviceRow {...card} size={size} />}>
			<DeviceCard {...card} size={size} />
		</Suspense>
	);
}

/** How old the reading is, with the room as its note. */
function readingAge(provider: Provider, room?: string): Reading {
	const checkedAt = provider.reading?.checkedAt;
	if (!checkedAt) return { status: "unknown", note: "Not checked" };
	if (Date.parse(checkedAt) - Date.now() > clockSkewMs)
		return { status: "unknown", note: "Check time is unclear" };
	return {
		status: connectionHealth(provider).state === "stale" ? "stale" : "current",
		at: relativeTime(checkedAt),
		...(room && { note: room }),
	};
}

const inHome = (device: RelayDevice, home: Provider, several: boolean) =>
	several ? { ...device, name: `${device.name} · ${home.name}` } : device;

function deviceWidget(
	id: string,
	screen: WidgetScreen,
	providerId: string,
	card: Omit<DeviceCardProps, "size">,
): WidgetDefinition {
	const widget = { id, defaultSize: 1, ownPinnedSize: true } as const;
	return {
		...widget,
		title: card.device.name,
		pinnable: true,
		hiddenWith: `smart-provider:${providerId}`,
		content: <DeviceWidget screen={screen} widget={widget} {...card} />,
	};
}

/**
 * A widget for every device with a safe match, and the items that keep a row.
 * A connection that does not save states has nothing for a card to show.
 */
export function deviceWidgets(
	provider: Provider,
	items: ReadingItem[],
	screen: WidgetScreen,
	onDetails: (item: ReadingItem) => void,
	/** With more than one home, each device says whose it is. */
	several = false,
): { widgets: WidgetDefinition[]; rows: ReadingItem[] } {
	const widgets: WidgetDefinition[] = [];
	const rows: ReadingItem[] = [];
	const rooms = new Map(
		provider.reading?.items
			.filter(({ kind }) => kind === "room")
			.map(({ labels, name }) => [labels?.area, name]),
	);
	for (const item of items) {
		const device = provider.homeStates ? relayDevice(item) : undefined;
		const id = device && deviceWidgetId(provider.id, item.id);
		if (!device || !id) {
			rows.push(item);
			continue;
		}
		const room = item.labels?.area && rooms.get(item.labels.area);
		widgets.push(
			deviceWidget(id, screen, provider.id, {
				device: inHome(device, provider, several),
				kind: item.status,
				reading: readingAge(provider, room),
				room,
				home: several ? provider.name : undefined,
				source: provider.name,
				onDetails: () => onDetails(item),
			}),
		);
	}
	return { widgets, rows };
}

/** Pinned devices the last check does not have: they stay on Overview, as unknown. */
export function missingDeviceWidgets(
	provider: Provider,
	pinned: readonly string[],
	known: readonly WidgetDefinition[],
	inspect: Inspect,
	several = false,
): WidgetDefinition[] {
	const { reading } = provider;
	const reason = !reading
		? "Not checked"
		: !reading.ok
			? "Last check failed"
			: provider.homeStates
				? "Not in the last check"
				: "States are not saved";
	return pinned
		.filter((id) => !known.some((widget) => widget.id === id))
		.flatMap((id) => {
			const missing = missingDevice(provider.id, id);
			if (!missing) return [];
			const device = inHome(missing, provider, several);
			const fields: Fields = [
				["Source", provider.name],
				["Status", device.state],
				["Details", reason],
				["Checked", reading?.checkedAt],
			];
			return [
				deviceWidget(id, "pinned", provider.id, {
					device,
					kind: "Device",
					reading: { status: "unknown", note: reason },
					home: several ? provider.name : undefined,
					source: provider.name,
					onDetails: () => inspect(device.name, fields),
				}),
			];
		});
}

/** Devices a page shows before somebody asks for all of them. */
export const firstDevices = 24;

/** Fold the devices after the first ones, in the order the person gave them. */
export function foldDevices(
	widgets: readonly WidgetDefinition[],
	order: readonly string[],
	hidden: readonly string[],
): { widgets: WidgetDefinition[]; shown: number; total: number } {
	const byId = new Map(widgets.map((widget) => [widget.id, widget]));
	const devices = order.filter(
		(id) =>
			byId.get(id)?.hiddenWith && !byId.get(id)?.folded && !hidden.includes(id),
	);
	const folded = new Set(devices.slice(firstDevices));
	return {
		widgets: widgets.map((widget) =>
			folded.has(widget.id) ? { ...widget, folded: true } : widget,
		),
		shown: devices.length - folded.size,
		total: devices.length,
	};
}

function SampleWidget({
	screen,
	widget,
	...card
}: CardPlace & {
	id: SampleId;
	state: State;
	onState: (id: SampleId, state: State) => void;
}) {
	const size = useRelaySize({ screen, widget });
	return (
		<SuspenseBoundary
			fallback={
				<output className="hub-card hub-caption block">
					Loading sample card…
				</output>
			}
		>
			<SampleCard {...card} size={size} />
		</SuspenseBoundary>
	);
}

/** Three working cards for the sample. They change this tab only. */
export function sampleWidgets(
	home: SampleHome,
	screen: WidgetScreen,
	onState: (id: SampleId, state: State) => void,
): WidgetDefinition[] {
	return (["lamps", "shades", "thermostat"] as const).map((id) => {
		const widget = {
			id: `demo-${id}`,
			defaultSize: 2,
			ownPinnedSize: true,
		} as const;
		return {
			...widget,
			title: `Sample ${id}`,
			pinnable: true,
			content: (
				<SampleWidget
					screen={screen}
					widget={widget}
					id={id}
					state={home[id]}
					onState={onState}
				/>
			),
		};
	});
}
