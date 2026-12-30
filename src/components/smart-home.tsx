import { Lightbulb, MonitorPlay, Plug, Search } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { relativeTime } from "./briefing";
import { connectionHealth } from "./connection-health";
import type { Fields, Inspect } from "./hub-panels";
import { collectStreams } from "./media-model";
import { HeaderAction, PageActions } from "./page-header";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
	useOptionalWidgetLayout,
	type WidgetDefinition,
	WidgetGrid,
	WidgetLayoutProvider,
} from "./widget-grid";

/** Return the two explicitly simulated scenes used by the offline demo. */
export function demoScene(movieNight: boolean) {
	return movieNight
		? {
				name: "Movie night",
				summary: "Lamps at 15% · Shades closed",
				lamps: "15%",
				shades: "Closed",
				action: "Restore previous scene",
			}
		: {
				name: "Evening",
				summary: "Lamps at 80% · Shades open",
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
			...Object.entries(item.labels ?? {}).flat(),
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
	const scene = demoScene(movieNight);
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
					<p className="hub-caption">{scene.summary}</p>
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
									<dd>{scene.lamps}</dd>
								</div>
								<div>
									<dt>Shades</dt>
									<dd>{scene.shades}</dd>
								</div>
								<div>
									<dt>Thermostat</dt>
									<dd>71°F</dd>
								</div>
							</dl>
						</div>
					</section>
					<Button
						className="h-12 w-full"
						onClick={() => {
							setMovieNight((current) => !current);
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
	if (overviewPins) {
		return (
			<WidgetGrid
				screen="smart"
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
		{ id: "other", title: "Other entities", items: [] },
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

function readingFields(provider: Provider, item: ReadingItem): Fields {
	return [
		["Source", provider.name],
		["Kind", item.kind],
		["Status", item.status],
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
	sample,
	inspect,
	manage,
	onMedia,
	busy = false,
	failed = false,
	scenes,
	overviewPins = false,
}: SmartHomeProps) {
	const [query, setQuery] = useState("");
	const filterId = useId();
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
	const activeStreams = sample ? [] : collectStreams(providers).streams;

	if (sample) return <DemoHome onMedia={onMedia} overviewPins={overviewPins} />;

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
						confirmed entity readings.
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
							placeholder="Filter lights, rooms, scenes and entities"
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
		for (const { provider, items } of visible) {
			widgets.push({
				id: `smart-provider:${provider.id}`,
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
								No entity readings were returned in the latest check.
							</p>
						) : (
							<>
								<p className="smart-reading-note">
									{provider.homeNetwork === true
										? "People and presence states are never saved. The network devices your router lists are used only to name devices."
										: "People, device trackers and presence states are never saved."}
									{provider.homeStates !== true &&
										" What devices are doing is not saved for this connection."}
									{!provider.reading.items.some(
										(item) => item.kind === "room",
									) &&
										(provider.homeRooms === true
											? " Home Assistant returned no rooms."
											: " Rooms are off for this connection.")}
								</p>
								<div className="smart-reading-groups">
									{groupReadings(items, provider.reading.items).map((group) => (
										<section key={group.id} aria-label={group.title}>
											{group.room ? (
												<div className="smart-room-heading">
													<h4>{group.title}</h4>
													<span className="hub-caption">
														{[group.room.status, group.room.detail]
															.filter(Boolean)
															.join(" · ")}
													</span>
												</div>
											) : (
												<h4>{group.title}</h4>
											)}
											<div className="divide-y">
												{group.items.map((item) => (
													<button
														type="button"
														className="hub-row min-h-14 w-full justify-between gap-3 py-3"
														key={item.id}
														aria-label={`Inspect ${item.name} reading`}
														onClick={() =>
															inspect(item.name, readingFields(provider, item))
														}
													>
														<span className="min-w-0 text-left">
															<strong className="block">{item.name}</strong>
															<span className="hub-caption block">
																{[item.status, item.detail]
																	.filter(Boolean)
																	.join(" · ")}
															</span>
														</span>
														<span className="hub-caption shrink-0">
															Details
														</span>
													</button>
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
				screen="smart"
				label="Pinned Smart Home widgets"
				definitions={widgets}
				pinnedOnly
			/>
		);
	}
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
				definitions={widgets}
			/>
		</section>
	);
}

/** Home Assistant readings, scenes for administrators, and a clearly isolated interactive demo. */
export function SmartHome(props: SmartHomeProps) {
	const layout = useOptionalWidgetLayout();
	if (layout) return <SmartHomeContent {...props} />;
	return (
		<WidgetLayoutProvider userScope={props.userId ?? "sample"}>
			<SmartHomeContent {...props} />
		</WidgetLayoutProvider>
	);
}
