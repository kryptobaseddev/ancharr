import { useSelector } from "@tanstack/react-store";
import { Lightbulb, MonitorPlay, Plug, Search } from "lucide-react";
import { type ReactNode, useCallback, useId, useMemo, useState } from "react";
import {
	homeRoomsMissingId,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
import { relativeTime } from "./briefing";
import { connectionHealth } from "./connection-health";
import type { Fields, Inspect } from "./hub-panels";
import { collectStreams } from "./media-model";
import { HeaderAction, PageActions } from "./page-header";
import { deviceWidgetId, widgetPrefix } from "./relay-device";
import {
	applySampleScene,
	type SampleHome,
	type SampleId,
	sampleHome,
	sampleValues,
} from "./relay-sample";
import {
	deviceWidgets,
	foldDevices,
	missingDeviceWidgets,
	ReadingRow,
	sampleWidgets,
} from "./relay-widgets";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
	useOptionalWidgetLayout,
	type WidgetDefinition,
	WidgetGrid,
	WidgetLayoutProvider,
} from "./widget-grid";
import { resolveWidgetScreen } from "./widget-layout";

/** Return the two explicitly simulated scenes used by the offline demo. */
export function demoScene(movieNight: boolean) {
	return movieNight
		? {
				name: "Movie night",
				lamps: "15%",
				shades: "Closed",
				action: "Restore previous scene",
			}
		: {
				name: "Evening",
				lamps: "80%",
				shades: "Open",
				action: "Start movie night",
			};
}

/** Filter only fields returned in a confirmed provider reading. */
export function filterHomeItems(provider: Provider, query: string) {
	const term = query.trim().toLowerCase();
	const all = provider.reading?.items ?? [];
	if (!term) return all;
	const matches = all.filter((item) =>
		[
			item.id,
			item.name,
			item.kind,
			item.status,
			item.detail,
			...Object.entries(item.labels ?? {})
				// Searching for "dimmer" should not find a lamp without one.
				.filter(([key]) => key !== "without")
				.flat(),
		]
			.filter(Boolean)
			.join(" ")
			.toLowerCase()
			.includes(term),
	);
	const matchingRooms = new Set(
		matches
			.filter((item) => item.kind === "room")
			.map((item) => item.labels?.area)
			.filter(Boolean),
	);
	return all.filter(
		(item) => matches.includes(item) || matchingRooms.has(item.labels?.area),
	);
}

function DemoHome({
	onMedia,
	overviewPins = false,
}: {
	onMedia?: () => void;
	overviewPins?: boolean;
}) {
	const [movieNight, setMovieNight] = useState(false);
	const [notice, setNotice] = useState("");
	const [home, setHome] = useState(sampleHome);
	const onState = useCallback(
		(id: SampleId, state: SampleHome[SampleId]) =>
			setHome((current) => ({ ...current, [id]: state })),
		[],
	);
	const scene = demoScene(movieNight);
	const values = sampleValues(home);
	const widgets: WidgetDefinition[] = [
		{
			id: "demo-scene",
			title: scene.name,
			defaultSize: 4,
			pinnable: true,
			content: (
				<section className="hub-card smart-scene" aria-label="Simulated scene">
					<div className="flex items-start justify-between gap-3">
						<span className="hub-icon text-(--ancharr-warning)">
							<Lightbulb aria-hidden />
						</span>
						<span className="hub-status warn">Simulated</span>
					</div>
					<h3>{scene.name}</h3>
					<p className="hub-caption">
						Lamps {values.lamps} · Shades {values.shades.toLowerCase()}
					</p>
				</section>
			),
		},
		{
			id: "demo-controls",
			title: "Simulated room controls",
			defaultSize: 4,
			pinnable: true,
			content: (
				<div className="grid gap-3">
					<section aria-labelledby="demo-controls-title">
						<h3 id="demo-controls-title" className="hub-heading mb-2">
							Simulated room controls
						</h3>
						<div className="hub-card">
							<dl className="hub-fields mt-0">
								<div>
									<dt>Lamps</dt>
									<dd>{values.lamps}</dd>
								</div>
								<div>
									<dt>Shades</dt>
									<dd>{values.shades}</dd>
								</div>
								<div>
									<dt>Thermostat</dt>
									<dd>{values.thermostat}</dd>
								</div>
							</dl>
						</div>
					</section>
					<Button
						className="h-12 w-full"
						onClick={() => {
							setMovieNight(!movieNight);
							setHome((current) => applySampleScene(current, !movieNight));
							setNotice(
								movieNight
									? "Simulated Evening scene restored. No devices were contacted."
									: "Simulated Movie night scene selected. No devices were contacted.",
							);
						}}
					>
						<Lightbulb aria-hidden />
						{scene.action}
					</Button>
					<output className="hub-caption block empty:hidden" aria-live="polite">
						{notice}
					</output>
				</div>
			),
		},
	];
	if (onMedia) {
		widgets.push({
			id: "demo-media",
			title: "Living room playback",
			defaultSize: 4,
			pinnable: true,
			content: (
				<button
					type="button"
					className="hub-card hub-row w-full"
					onClick={onMedia}
				>
					<span className="hub-icon text-primary">
						<MonitorPlay aria-hidden />
					</span>
					<span className="min-w-0 grow text-left">
						<strong className="block">Dune: Part Two</strong>
						<span className="hub-caption block">
							Plex · Living room · Sample
						</span>
					</span>
				</button>
			),
		});
	}
	widgets.push(
		...sampleWidgets(home, overviewPins ? "pinned" : "smart", onState),
	);
	if (overviewPins) {
		return (
			<WidgetGrid
				screen="pinned"
				label="Pinned Smart Home widgets"
				definitions={widgets}
				pinnedOnly
			/>
		);
	}
	return (
		<section className="smart-home" aria-labelledby="demo-home-title">
			<header>
				<h2 id="demo-home-title" className="hub-heading">
					Living room
				</h2>
				<p className="hub-caption mt-2">
					Home Assistant · Simulated demo · No reading timestamp
				</p>
			</header>
			<p className="smart-demo-notice" role="note">
				Demo state is local to this tab. No devices are contacted and no
				requests are sent.
			</p>
			<WidgetGrid
				screen="smart"
				label="Smart Home widgets"
				definitions={widgets}
			/>
		</section>
	);
}

type HomeGroup = {
	id: string;
	title: string;
	items: ReadingItem[];
	room?: ReadingItem;
};

function groupReadings(items: ReadingItem[], allItems: ReadingItem[]) {
	const roomGroups: HomeGroup[] = allItems
		.filter((item) => item.kind === "room")
		.map((room) => ({
			id: room.id,
			title: room.name,
			room,
			items: items.filter(
				(item) =>
					item.kind !== "room" &&
					room.labels?.area !== undefined &&
					item.labels?.area === room.labels.area,
			),
		}))
		.filter(
			(group) =>
				items.some((item) => item === group.room) || group.items.length > 0,
		);
	const assigned = new Set(roomGroups.flatMap((group) => group.items));
	const remaining = items.filter(
		(item) => item.kind !== "room" && !assigned.has(item),
	);
	const groups: HomeGroup[] = [
		{ id: "lights", title: "Lights", items: [] },
		{ id: "scenes", title: "Scenes", items: [] },
		{ id: "other", title: "Other devices", items: [] },
	];
	for (const item of remaining) {
		const group =
			item.kind === "scene"
				? groups[1]
				: item.labels?.domain === "light"
					? groups[0]
					: groups[2];
		group.items.push(item);
	}
	return [...roomGroups, ...groups.filter((group) => group.items.length > 0)];
}

/** Readings saved by earlier versions count "entities". */
const inDevices = (text: string) =>
	text.replace(/\b(\d+) entit(?:y|ies)\b/g, (_, count: string) =>
		count === "1" ? "1 device" : `${count} devices`,
	);

function readingFields(provider: Provider, item: ReadingItem): Fields {
	return [
		["Source", provider.name],
		["Kind", item.kind],
		["Status", inDevices(item.status)],
		["Details", item.detail],
		["Progress", item.progress === undefined ? undefined : `${item.progress}%`],
		["Checked", provider.reading?.checkedAt],
		[
			"Room",
			item.labels?.area &&
				provider.reading?.items.find(
					({ kind, labels }) =>
						kind === "room" && labels?.area === item.labels?.area,
				)?.name,
		],
		// A checksum of a scene's members says nothing to a person.
		...Object.entries(item.labels ?? {}).filter(([key]) => key !== "members"),
	];
}

type SmartHomeProps = {
	providers: Provider[];
	sample: boolean;
	inspect: Inspect;
	manage?: () => void;
	onMedia?: () => void;
	busy?: boolean;
	failed?: boolean;
	/** The scene controls, for a signed-in administrator only. */
	scenes?: ReactNode;
	userId?: string;
	overviewPins?: boolean;
};

function SmartHomeContent({
	providers,
	inspect,
	manage,
	onMedia,
	busy = false,
	failed = false,
	scenes,
	overviewPins = false,
}: Omit<SmartHomeProps, "sample">) {
	const [query, setQuery] = useState("");
	const filterId = useId();
	const layout = useOptionalWidgetLayout();
	if (!layout) throw new Error("Smart Home requires a WidgetLayoutProvider");
	const saved = useSelector(layout.store, (state) => state);
	const [showAll, setShowAll] = useState(false);
	const homeProviders = useMemo(
		() => providers.filter((provider) => provider.driver === "home-assistant"),
		[providers],
	);
	const visible = useMemo(() => {
		const term = query.trim().toLowerCase();
		return homeProviders.flatMap((provider) => {
			const providerMatches =
				!term || provider.name.toLowerCase().includes(term);
			const items = filterHomeItems(provider, query);
			if (!providerMatches && items.length === 0) return [];
			return [
				{
					provider,
					items: providerMatches ? (provider.reading?.items ?? []) : items,
				},
			];
		});
	}, [homeProviders, query]);
	const activeStreams = collectStreams(providers).streams;

	const widgets: WidgetDefinition[] = [];
	if (
		failed ||
		(busy && homeProviders.length === 0) ||
		homeProviders.length === 0
	) {
		widgets.push({
			id: "home-status",
			adjustableHeight: false,
			title: "Home Assistant status",
			defaultSize: 4,
			content: failed ? (
				<section className="hub-card" role="alert">
					<h3 className="hub-heading">Smart home readings unavailable</h3>
					<p className="hub-caption mt-2">
						The saved connection list could not be loaded. No device state is
						available.
					</p>
				</section>
			) : busy ? (
				<section className="hub-card" aria-busy="true">
					<output className="hub-caption block">
						Loading saved Home Assistant connections…
					</output>
				</section>
			) : (
				<section className="hub-card">
					<h3 className="hub-heading">No Home Assistant connection</h3>
					<p className="hub-caption mt-2">
						Pair a read-only Home Assistant connection and run Check to see
						confirmed device readings.
					</p>
				</section>
			),
		});
	} else {
		if (scenes) {
			widgets.push({
				id: "smart-scenes",
				title: "Smart Home scenes",
				defaultSize: 4,
				pinnable: true,
				content: scenes,
			});
		}
		if (onMedia && activeStreams.length > 0) {
			widgets.push({
				id: "smart-now-playing",
				title: "Now playing",
				defaultSize: 4,
				pinnable: true,
				content: (
					<section className="hub-card" aria-labelledby="smart-now-playing">
						<h3 id="smart-now-playing" className="hub-heading">
							Now playing
						</h3>
						<div className="divide-y">
							{activeStreams.slice(0, 3).map((entry) => (
								<button
									type="button"
									key={entry.id}
									className="hub-row min-h-14 w-full py-3"
									onClick={onMedia}
								>
									<span className="hub-icon text-primary">
										<MonitorPlay aria-hidden />
									</span>
									<span className="min-w-0 grow text-left">
										<strong className="block wrap-anywhere">
											{entry.item.name}
										</strong>
										<span className="hub-caption block wrap-anywhere">
											{[
												entry.item.status,
												entry.provider.name,
												entry.provider.reading &&
													`Checked ${relativeTime(entry.provider.reading.checkedAt)}`,
											]
												.filter(Boolean)
												.join(" · ")}
										</span>
									</span>
								</button>
							))}
						</div>
					</section>
				),
			});
		}
		widgets.push({
			id: "smart-filter",
			adjustableHeight: false,
			title: "Filter Home Assistant readings",
			defaultSize: 4,
			content: (
				<div className="flex flex-wrap content-start items-end gap-2">
					<label className="relative block min-w-0 grow" htmlFor={filterId}>
						<span className="sr-only">Filter Home Assistant readings</span>
						<Search
							aria-hidden
							className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground"
						/>
						<Input
							id={filterId}
							type="search"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							placeholder="Filter lights, rooms, scenes and devices"
							className="h-11 pl-9"
						/>
					</label>
					{query && (
						<Button
							variant="outline"
							className="h-11"
							onClick={() => setQuery("")}
						>
							Clear filter
						</Button>
					)}
				</div>
			),
		});
		if (visible.length === 0) {
			widgets.push({
				id: "smart-no-matches",
				adjustableHeight: false,
				title: "No matching readings",
				defaultSize: 4,
				content: (
					<section className="hub-card">
						<p>No Home Assistant readings match this filter.</p>
					</section>
				),
			});
		}
		for (const provider of homeProviders) {
			// What the filter leaves out is folded: it keeps its place in the saved order.
			const found = visible.find((match) => match.provider === provider);
			const items = found?.items ?? [];
			const all = provider.reading?.items ?? [];
			const matches = new Set(
				items.map((item) => deviceWidgetId(provider.id, item.id)),
			);
			const details = (item: ReadingItem) =>
				inspect(item.name, readingFields(provider, item));
			const devices = deviceWidgets(
				provider,
				groupReadings(all, all).flatMap((group) => group.items),
				overviewPins ? "pinned" : "smart",
				details,
				homeProviders.length > 1,
			);
			widgets.push(
				...devices.widgets.map((widget) => ({
					...widget,
					folded: !matches.has(widget.id),
				})),
			);
			if (overviewPins)
				widgets.push(
					...missingDeviceWidgets(
						provider,
						saved.pinned,
						devices.widgets,
						inspect,
						homeProviders.length > 1,
					),
				);
			// A pinned connection stands alone on Overview, so there it lists everything.
			const rows = overviewPins
				? items
				: devices.rows.filter((item) => items.includes(item));
			const groups = groupReadings(rows, all).filter(
				(group) => group.items.length > 0,
			);
			const cardsIn = (area: string | undefined) =>
				overviewPins || area === undefined
					? 0
					: items.filter(
							(item) =>
								item.kind !== "room" &&
								item.labels?.area === area &&
								!rows.includes(item),
						).length;
			widgets.push({
				id: `smart-provider:${provider.id}`,
				owns: widgetPrefix(provider.id),
				folded: !found,
				title: provider.name,
				defaultSize: 4,
				pinnable: true,
				content: (
					<section
						className="hub-card smart-provider"
						aria-label={provider.name}
					>
						<header className="flex flex-wrap items-start justify-between gap-3">
							<div>
								<h3 className="hub-heading">{provider.name}</h3>
								<p className="hub-caption mt-1">Home Assistant</p>
							</div>
							{provider.reading && (
								<time
									className="hub-caption"
									dateTime={provider.reading.checkedAt}
								>
									Checked{" "}
									{new Date(provider.reading.checkedAt).toLocaleString()}
								</time>
							)}
						</header>
						{connectionHealth(provider).state === "stale" && (
							<p className="text-sm text-(--ancharr-warning)">
								{connectionHealth(provider).label} · States may have changed
							</p>
						)}
						{!provider.reading ? (
							<p className="hub-caption">
								Not checked · No device readings are available.
							</p>
						) : !provider.reading.ok ? (
							<div role="alert">
								<p className="text-sm text-(--ancharr-warning)">
									Last check failed · Device state unavailable
								</p>
								<p className="hub-caption mt-1">{provider.reading.detail}</p>
							</div>
						) : items.length === 0 ? (
							<p className="hub-caption">
								No device readings were returned in the latest check.
							</p>
						) : (
							<>
								<p className="smart-reading-note">
									{provider.homeNetwork === true
										? "People and presence states are never saved. The network devices your router lists are used only to name devices."
										: "People, device trackers and presence states are never saved."}
									{provider.homeStates !== true &&
										" What devices are doing is not saved for this connection."}
									{all.some((item) => item.id === homeRoomsMissingId)
										? " Rooms are missing: Home Assistant refused the request for them."
										: !all.some((item) => item.kind === "room") &&
											(provider.homeRooms === true
												? " Home Assistant returned no rooms."
												: " Rooms are off for this connection.")}
								</p>
								{groups.length === 0 && (
									<p className="hub-caption">
										{items.some((item) => item.kind !== "room")
											? "Every device found here has a card of its own."
											: "No device was found here."}
									</p>
								)}
								<div className="smart-reading-groups empty:hidden">
									{groups.map((group) => (
										<section key={group.id} aria-label={group.title}>
											{group.room ? (
												<div className="smart-room-heading">
													<h4>{group.title}</h4>
													<span className="hub-caption">
														{[
															inDevices(group.room.status),
															group.room.detail,
															cardsIn(group.room.labels?.area) > 0 &&
																`${cardsIn(group.room.labels?.area)} shown as cards`,
														]
															.filter(Boolean)
															.join(" · ")}
													</span>
												</div>
											) : (
												<h4>{group.title}</h4>
											)}
											<div className="divide-y">
												{group.items.map((item) => (
													<ReadingRow
														key={item.id}
														name={item.name}
														text={[inDevices(item.status), item.detail]
															.filter(Boolean)
															.join(" · ")}
														onDetails={() => details(item)}
													/>
												))}
											</div>
										</section>
									))}
								</div>
							</>
						)}
					</section>
				),
			});
		}
	}

	if (overviewPins) {
		return (
			<WidgetGrid
				screen="pinned"
				label="Pinned Smart Home widgets"
				definitions={widgets}
				pinnedOnly
			/>
		);
	}
	const { order, hidden } = resolveWidgetScreen(saved, "smart", widgets);
	const devices = foldDevices(widgets, order, hidden);
	// A card moved behind the fold would seem to vanish.
	const more = !showAll && !layout.editing && devices.total > devices.shown;
	return (
		<section className="smart-home" aria-labelledby="smart-home-title">
			<header className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h2 id="smart-home-title" className="hub-heading">
						Home Assistant readings
					</h2>
					<p className="hub-caption mt-2">
						Latest confirmed Home Assistant readings
						{scenes ? "" : " · Read only"}
					</p>
				</div>
			</header>
			{manage && (
				<PageActions>
					<HeaderAction
						icon={<Plug aria-hidden />}
						label="Manage connections"
						onClick={manage}
					/>
				</PageActions>
			)}
			<WidgetGrid
				screen="smart"
				label="Smart Home widgets"
				definitions={more ? devices.widgets : widgets}
			/>
			{more && (
				<div className="flex flex-wrap items-center gap-3">
					<p className="hub-caption">
						{devices.shown} of {devices.total} device cards shown
					</p>
					<Button
						variant="outline"
						className="h-11"
						onClick={() => setShowAll(true)}
					>
						Show all
					</Button>
				</div>
			)}
		</section>
	);
}

/** Home Assistant readings, scenes for administrators, and a clearly isolated interactive demo. */
export function SmartHome({ sample, ...props }: SmartHomeProps) {
	const layout = useOptionalWidgetLayout();
	const home = sample ? (
		<DemoHome onMedia={props.onMedia} overviewPins={props.overviewPins} />
	) : (
		<SmartHomeContent {...props} />
	);
	if (layout) return home;
	return (
		<WidgetLayoutProvider userScope={props.userId ?? "sample"}>
			{home}
		</WidgetLayoutProvider>
	);
}
