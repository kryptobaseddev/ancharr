import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	AlertTriangle,
	Calendar,
	Check,
	ChevronRight,
	CircleHelp,
	Clapperboard,
	Download,
	Info,
	Layers,
	Library,
	Pause,
	Play,
	RefreshCw,
	Search,
	Trash2,
	X,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import {
	driverLabels,
	type Provider,
	type Reading,
} from "#/lib/adapters/providers";
import { searchLimits, searchRows } from "#/lib/inventory-search";
import { useMediaQuery } from "#/lib/media-query";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { sampleDownloads } from "#/lib/routines/sample";
import { relativeTime } from "./briefing";
import { providersQueryRoot } from "./connections";
import type { HubService } from "./hub-data";
import { type Inspect, Meter, ServiceTile } from "./hub-panels";
import {
	ALL_MEDIA_DRIVERS,
	collectDownloads,
	collectLibraries,
	collectLibraryActivity,
	collectPendingRequests,
	collectQueueHistory,
	collectStreams,
	type DownloadOperation,
	type DownloadQueueRow,
	downloadQueueRow,
	downloadSearch,
	downloadsControlQueryKey,
	downloadsControlQueryRoot,
	extractDownloadTransferId,
	type MediaReadingEntry,
	type MediaSourceStatus,
	type TransferEntry,
	type TransferState,
	transferControlCapability,
	transferPath,
	transferStates,
} from "./media-model";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";

export interface MediaConnectionsModel {
	sample: boolean;
	isAdmin: boolean;
	busy: boolean;
	failed: boolean;
	notice: string;
	providers: Provider[];
}

const streams = [
	{
		name: "Dune: Part Two",
		room: "Living room",
		app: "Plex",
		quality: "4K",
		percent: 61,
	},
	{
		name: "Severance",
		room: "Bedroom",
		app: "Jellyfin",
		quality: "HD",
		percent: 37,
	},
];

function entryFields(entry: MediaReadingEntry): [string, string | undefined][] {
	return [
		[
			"Source",
			`${entry.provider.name} (${driverLabels[entry.provider.driver]})`,
		],
		["Status", entry.item.status],
		["Details", entry.item.detail],
		[
			"Progress",
			entry.item.progress === undefined ? undefined : `${entry.item.progress}%`,
		],
		[
			"Checked",
			`${new Date(entry.checkedAt).toLocaleString()}${entry.stale ? " · Out of date" : ""}`,
		],
		["Freshness", entry.health.label],
		...Object.entries(entry.item.labels ?? {}),
	];
}

function transferMeterColor(entry: TransferEntry): string {
	if (entry.transferState === "paused" || entry.transferState === "warning")
		return "var(--ancharr-warning)";
	if (entry.transferState === "queued") return "var(--ancharr-purple)";
	return "var(--ancharr-blue)";
}

/** Phones and tablets list a queue as cards: its five columns need the width of a desktop. */
const COMPACT_QUEUE = "(max-width: 1023.98px)";
/** A queue longer than this gets search and state filters. A shorter one is read at a glance. */
const QUEUE_SEARCH_FROM = 8;

const stateLabels: Record<TransferState, string> = {
	active: "Active",
	paused: "Paused",
	queued: "Queued",
	warning: "Needs attention",
	unknown: "Other",
};

/** Search and state filters of a long queue. The live and the sample queue both go through here. */
function useQueueSearch(rows: DownloadQueueRow[]) {
	const [search, setSearch] = useState("");
	const [state, setState] = useState<TransferState | "all">("all");
	const inputId = useId();
	const searchable = rows.length > QUEUE_SEARCH_FROM;
	const present = transferStates.filter((value) =>
		rows.some((row) => row.state === value),
	);
	const stateMissing = state !== "all" && !present.includes(state);
	const activeState: TransferState | "all" =
		searchable && !stateMissing ? state : "all";
	const activeSearch = searchable ? search : "";
	useEffect(() => {
		if (!searchable) {
			if (search) setSearch("");
			if (state !== "all") setState("all");
			return;
		}
		if (stateMissing) setState("all");
	}, [searchable, search, state, stateMissing]);
	if (!searchable)
		return { shown: (_id: string) => true, controls: null, none: null };
	const found = searchRows(downloadSearch, rows, {
		search: activeSearch,
		filters:
			activeState === "all"
				? []
				: [{ field: "state", op: "eq", value: activeState }],
	}).rows;
	const ids = new Set(found.map(({ id }) => id));
	return {
		shown: (id: string) => ids.has(id),
		controls: (
			<div data-queue-search className="mb-3 space-y-2">
				<div className="flex flex-wrap items-center gap-2">
					<label
						htmlFor={inputId}
						className="relative block min-w-0 flex-1 basis-60"
					>
						<span className="sr-only">Search downloads</span>
						<Search
							aria-hidden
							className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground"
						/>
						<Input
							id={inputId}
							type="search"
							value={activeSearch}
							onChange={(event) => setSearch(event.target.value)}
							maxLength={searchLimits.text}
							placeholder="Search by title, source or status"
							autoComplete="off"
							className="h-11 pl-9"
						/>
					</label>
					<fieldset className="flex flex-wrap gap-1">
						<legend className="sr-only">Filter by state</legend>
						{(["all", ...present] as const).map((value) => (
							<button
								key={value}
								type="button"
								aria-pressed={activeState === value}
								data-queue-state={value}
								className="min-h-11 min-w-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
								onClick={() => setState(value)}
							>
								{value === "all" ? "All" : stateLabels[value]}
							</button>
						))}
					</fieldset>
				</div>
				<output className="hub-caption block" aria-live="polite">
					Showing {found.length} of {rows.length}
				</output>
			</div>
		),
		none: found.length ? null : (
			<div className="flex flex-wrap items-center gap-3 py-2">
				<p className="hub-caption">No downloads match this search.</p>
				<button
					type="button"
					className="hub-link"
					onClick={() => {
						setSearch("");
						setState("all");
					}}
				>
					Clear search and filters
				</button>
			</div>
		),
	};
}

interface QueueCard {
	id: string;
	name: string;
	source: string;
	progress?: number;
	color: string;
	status: string;
	timeLeft?: string;
	detail?: string;
	warn: boolean;
	stale?: boolean;
	/** Set where a card selects its transfer; left out where it opens details elsewhere. */
	pressed?: boolean;
	open: () => void;
	action?: ReactNode;
}

/** A queue below the desktop: one labelled card per transfer, with its details and its action. */
function QueueCards({
	cards,
	...label
}: {
	cards: QueueCard[];
	"aria-label"?: string;
	"aria-labelledby"?: string;
}) {
	return (
		<ul className="hub-list empty:hidden" data-queue-cards {...label}>
			{cards.map((card) => (
				<li
					key={card.id}
					className="queue-card"
					data-queue-card={card.id}
					data-selected={card.pressed ? "true" : undefined}
				>
					<button
						type="button"
						className="hub-row"
						aria-pressed={card.pressed}
						onClick={card.open}
					>
						<span className="min-w-0">
							<strong className="block">{card.name}</strong>
							<span className="hub-caption block">{card.source}</span>
							{card.stale && (
								<span className="hub-status warn mt-1">Out of date</span>
							)}
						</span>
					</button>
					<div className="queue-progress">
						<span className="sr-only">Progress</span>
						{card.progress === undefined ? (
							<span className="hub-caption">Not reported</span>
						) : (
							<>
								<Meter percent={card.progress} color={card.color} />
								<span>{card.progress}%</span>
							</>
						)}
					</div>
					<div
						className={`queue-status ${card.warn ? "text-(--ancharr-warning)" : ""}`}
					>
						<span className="sr-only">Status</span>
						<span className="block">{card.status}</span>
						{card.timeLeft && (
							<span className="hub-caption block">{card.timeLeft}</span>
						)}
					</div>
					{card.detail && (
						<p className="queue-detail hub-caption">{card.detail}</p>
					)}
					{/* Last to be read, first row to the eye: the stylesheet places it beside the title. */}
					{card.action && <div className="queue-action">{card.action}</div>}
				</li>
			))}
		</ul>
	);
}

function SourceStatusList({
	sources,
	isAdmin,
	manage,
}: {
	sources: readonly MediaSourceStatus[];
	isAdmin: boolean;
	manage?: () => void;
}) {
	if (sources.length === 0) return null;
	return (
		<section className="hub-card space-y-3" aria-label="Source freshness">
			<header className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 className="hub-heading">Connected sources</h2>
					<p className="hub-caption">From the last check of each connection</p>
				</div>
				{isAdmin && manage && (
					<button type="button" className="hub-link" onClick={manage}>
						Connections
					</button>
				)}
			</header>
			<div className="divide-y">
				{sources.map(({ provider, health }) => (
					<div
						key={provider.id}
						className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
					>
						<div className="min-w-0">
							<strong className="font-medium">{provider.name}</strong>
							<span className="hub-caption ml-2">
								{driverLabels[provider.driver]}
							</span>
							{health.state === "failed" && provider.reading?.detail && (
								<p className="hub-caption mt-0.5 text-(--ancharr-warning)">
									{provider.reading.detail}
								</p>
							)}
							{health.state === "stale" && health.hint && (
								<p className="hub-caption mt-0.5">{health.hint}</p>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<span
								className={
									health.state === "ok" ? "hub-status" : "hub-status warn"
								}
								data-state={health.state}
							>
								{health.label}
							</span>
							{health.checkedAt && (
								<time className="hub-caption" dateTime={health.checkedAt}>
									Checked {new Date(health.checkedAt).toLocaleString()}
								</time>
							)}
						</div>
					</div>
				))}
			</div>
		</section>
	);
}

function ActivityRow({
	entry,
	icon,
	iconClass,
	inspect,
	stage = entry.item.status,
	subtitle,
	actionLabel = "Details",
	onAction,
}: {
	entry: MediaReadingEntry;
	icon: ReactNode;
	iconClass: string;
	inspect: Inspect;
	stage?: string;
	subtitle?: string;
	actionLabel?: string;
	onAction?: () => void;
}) {
	const openDetails = () => inspect(entry.item.name, entryFields(entry));
	return (
		<div className="media-activity-line">
			<button
				type="button"
				className="hub-row min-w-0"
				onClick={onAction ?? openDetails}
			>
				<span className={`hub-icon ${iconClass}`}>{icon}</span>
				<span className="min-w-0">
					<strong className="block wrap-anywhere">{entry.item.name}</strong>
					<span
						className={
							subtitle
								? "hub-caption block wrap-anywhere"
								: "hub-caption block wrap-anywhere @min-[860px]:hidden"
						}
					>
						{subtitle ?? `${entry.provider.name} · ${stage}`}
					</span>
					{/* In a narrow page the columns beside this name are gone, so their values are here. */}
					{(subtitle || entry.stale) && (
						<span className="hub-caption block wrap-anywhere @min-[860px]:hidden">
							{[
								subtitle && entry.provider.name,
								subtitle && stage,
								entry.stale && "Out of date",
							]
								.filter(Boolean)
								.join(" · ")}
						</span>
					)}
				</span>
			</button>
			<span className="hidden truncate @min-[860px]:block">
				{entry.provider.name}
			</span>
			<span className="hidden items-center gap-2 @min-[860px]:flex">
				<span>{stage}</span>
				{entry.stale && <span className="hub-status warn">Out of date</span>}
			</span>
			<button
				type="button"
				className="hub-link justify-self-start"
				onClick={onAction ?? openDetails}
			>
				{actionLabel}
			</button>
		</div>
	);
}

/** Signed-in Media screen (offline screens 20 & 42) backed strictly by saved provider and knowledge base state. */
export function MediaView({
	model,
	services,
	inspect,
	manage,
	onOpenDownloads,
	onOpenRequests,
	onSelectService,
	now = Date.now(),
}: {
	model: MediaConnectionsModel;
	services: HubService[];
	inspect: Inspect;
	manage?: () => void;
	/** With an entry id, Downloads opens with that transfer selected. */
	onOpenDownloads: (entryId?: string) => void;
	onOpenRequests: () => void;
	onSelectService: (service: HubService) => void;
	now?: number;
}) {
	const allSources = model.failed
		? []
		: model.providers.filter((provider) =>
				ALL_MEDIA_DRIVERS.includes(provider.driver),
			);
	const { sources: streamSources, streams: activeStreams } = collectStreams(
		model.providers,
		now,
	);
	const libraries = collectLibraries(model.providers, now);
	const { transfers } = collectDownloads(model.providers, now);
	const {
		sources: arrSources,
		missingTotals,
		missingItems,
		upcoming,
		healthAlerts,
	} = collectLibraryActivity(model.providers, now);
	const { sources: requestSources, requests: pendingRequests } =
		collectPendingRequests(model.providers, now);

	const combinedSources: MediaSourceStatus[] = [
		...streamSources,
		...arrSources,
		...requestSources,
	];

	if (model.failed) {
		return (
			<section className="hub-card space-y-2" role="alert">
				<h2 className="hub-heading">Media readings unavailable</h2>
				<p className="hub-caption">
					{model.notice ||
						"Could not load saved connections from Ancharr. No media state is available."}
				</p>
			</section>
		);
	}

	if (model.busy && allSources.length === 0) {
		return (
			<section className="hub-card" aria-busy="true" aria-live="polite">
				<p className="hub-caption">Loading saved media connections…</p>
			</section>
		);
	}

	const streamProblems = streamSources.filter(
		({ health }) => health.state === "failed" || health.state === "unchecked",
	);
	const pipelineCount =
		transfers.length +
		pendingRequests.length +
		upcoming.length +
		missingTotals.length +
		healthAlerts.length;

	return (
		<div className="space-y-5">
			<section className="hub-playing" aria-labelledby="media-now-playing">
				<header className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 id="media-now-playing" className="hub-heading">
							Now playing
						</h2>
						<p className="hub-caption">
							{streamSources.length === 0
								? "Plex, Jellyfin or Tautulli is not connected"
								: `${activeStreams.length} ${activeStreams.length === 1 ? "stream" : "streams"} from the last check`}
						</p>
					</div>
					<span className="hub-caption">
						{activeStreams.length}{" "}
						{activeStreams.length === 1 ? "item" : "items"}
					</span>
				</header>
				{streamSources.length === 0 ? (
					<div className="hub-card mt-2 space-y-2">
						<p className="hub-caption">
							{model.isAdmin
								? "Connect Plex, Jellyfin or Tautulli to see what is playing."
								: "No media server is connected yet."}
						</p>
						{model.isAdmin && manage && (
							<Button variant="outline" className="h-11" onClick={manage}>
								Open Connections
							</Button>
						)}
					</div>
				) : activeStreams.length === 0 ? (
					<div className="hub-card mt-2 space-y-2">
						<p className="hub-caption">
							{streamProblems.length === streamSources.length
								? "Playback state is unknown until a Plex, Jellyfin or Tautulli check succeeds."
								: "Nothing playing in the last check."}
						</p>
						{streamProblems.map(({ provider, health }) => (
							<p
								key={provider.id}
								className={
									health.state === "failed"
										? "text-sm text-(--ancharr-warning)"
										: "hub-caption"
								}
							>
								{provider.name}: {health.label}
								{provider.reading?.detail
									? ` · ${provider.reading.detail}`
									: ""}
							</p>
						))}
					</div>
				) : (
					<div className="hub-list">
						<div className="media-stream-line queue-head @max-[860px]:hidden">
							<span>Title</span>
							<span>Server</span>
							<span>Status</span>
							<span>Progress</span>
						</div>
						{activeStreams.map((entry, index) => {
							const color =
								index % 2 ? "var(--ancharr-purple)" : "var(--ancharr-warning)";
							return (
								<button
									key={entry.id}
									type="button"
									className="media-stream-line hub-row w-full"
									onClick={() => inspect(entry.item.name, entryFields(entry))}
								>
									<span className="flex min-w-0 items-center gap-3">
										<span className="hub-icon" style={{ color }}>
											<Play aria-hidden />
										</span>
										<span className="min-w-0">
											<strong className="block wrap-anywhere">
												{entry.item.name}
											</strong>
											<span className="hub-caption block wrap-anywhere">
												{[entry.item.detail, entry.provider.name]
													.filter(Boolean)
													.join(" · ")}
												<span className="@min-[860px]:hidden">
													{` · ${entry.item.status}`}
												</span>
											</span>
											{entry.item.labels?.position && (
												<span className="hub-caption block @min-[860px]:hidden">
													{entry.item.labels.position}
												</span>
											)}
											<time
												className="block text-xs text-muted-foreground"
												dateTime={entry.checkedAt}
											>
												Checked {new Date(entry.checkedAt).toLocaleString()}
												{entry.stale ? " · Out of date" : ""}
											</time>
										</span>
									</span>
									<span className="hidden truncate @min-[860px]:block">
										{entry.provider.name}
									</span>
									<span className="hidden items-center gap-2 @min-[860px]:flex">
										<span>{entry.item.status}</span>
										{entry.stale && (
											<span className="hub-status warn">Out of date</span>
										)}
									</span>
									<span className="flex items-center gap-3 text-sm text-(--ancharr-secondary)">
										{entry.item.progress !== undefined ? (
											<>
												<Meter percent={entry.item.progress} color={color} />
												<span className="shrink-0 text-right">
													{entry.item.progress}%
													{entry.item.labels?.position && (
														<span className="hub-caption block @max-[860px]:hidden">
															{entry.item.labels.position}
														</span>
													)}
												</span>
											</>
										) : (
											<span className="hub-caption">Progress not reported</span>
										)}
									</span>
								</button>
							);
						})}
					</div>
				)}
			</section>

			{streamSources.length > 0 && (
				<section className="hub-card" aria-labelledby="media-library">
					<header className="flex items-center justify-between gap-2">
						<h2 id="media-library" className="hub-heading">
							Library
						</h2>
						{libraries.length > 0 && (
							<span className="hub-caption">
								{libraries.length}{" "}
								{libraries.length === 1 ? "collection" : "collections"}
							</span>
						)}
					</header>
					{libraries.length === 0 && (
						<p className="hub-caption mt-2">
							{streamProblems.length === streamSources.length
								? "Library totals are unknown until a check succeeds."
								: "The last check holds no library totals."}
						</p>
					)}
					<ul className="mt-2 grid gap-x-6 @min-[560px]:grid-cols-2">
						{libraries.map((entry) => (
							<li key={entry.id} className="flex items-center gap-3 py-2">
								<span className="hub-icon text-primary">
									<Library aria-hidden />
								</span>
								<span className="min-w-0 wrap-anywhere">
									<strong className="block font-medium">
										{entry.item.name}
									</strong>
									<span className="hub-caption block">
										{entry.provider.name} ·{" "}
										{entry.item.status.replace(/^\d+/, (total) =>
											Number(total).toLocaleString("en-US"),
										)}
									</span>
									<time
										className="hub-caption block"
										dateTime={entry.checkedAt}
									>
										Checked {new Date(entry.checkedAt).toLocaleString()}
										{entry.stale ? " · Out of date" : ""}
									</time>
								</span>
							</li>
						))}
					</ul>
				</section>
			)}

			<section className="hub-card space-y-3" aria-labelledby="media-activity">
				<header className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 id="media-activity" className="hub-heading">
							Library activity
						</h2>
						<p className="hub-caption">
							Downloads, requests, upcoming releases and problems from the last
							check
						</p>
					</div>
					<div className="flex items-center gap-3">
						<button
							type="button"
							className="hub-link"
							onClick={() => onOpenDownloads()}
						>
							Open queue
						</button>
						<button type="button" className="hub-link" onClick={onOpenRequests}>
							{model.isAdmin ? "Review requests" : "View requests"}
						</button>
					</div>
				</header>
				{pipelineCount === 0 && missingItems.length === 0 ? (
					<p className="hub-caption">
						{allSources.length === 0
							? model.isAdmin
								? "No media apps are connected yet. Add them in Connections."
								: "No media apps are connected yet."
							: "No downloads, requests, upcoming releases or problems in the last check."}
					</p>
				) : (
					<div className="divide-y">
						<div className="media-activity-line queue-head @max-[860px]:hidden">
							<span>Title</span>
							<span>Managed by</span>
							<span>Stage</span>
							<span>Details</span>
						</div>
						{transfers.slice(0, 5).map((entry) => (
							<ActivityRow
								key={entry.id}
								entry={entry}
								icon={<Download aria-hidden />}
								iconClass="text-(--ancharr-blue)"
								inspect={inspect}
								stage={
									entry.item.progress !== undefined
										? `${entry.item.status} · ${entry.item.progress}%`
										: entry.item.status
								}
								actionLabel="View queue"
								onAction={() => onOpenDownloads(entry.id)}
							/>
						))}
						{pendingRequests.slice(0, 5).map((entry) => (
							<ActivityRow
								key={entry.id}
								entry={entry}
								icon={<Clapperboard aria-hidden />}
								iconClass="text-(--ancharr-warning)"
								inspect={inspect}
								actionLabel={model.isAdmin ? "Review request" : "View requests"}
								onAction={onOpenRequests}
							/>
						))}
						{upcoming.slice(0, 5).map((entry) => (
							<ActivityRow
								key={entry.id}
								entry={entry}
								icon={<Calendar aria-hidden />}
								iconClass="text-primary"
								inspect={inspect}
							/>
						))}
						{missingTotals.map((entry) => (
							<ActivityRow
								key={entry.id}
								entry={entry}
								icon={<Layers aria-hidden />}
								iconClass="text-(--ancharr-purple)"
								inspect={inspect}
							/>
						))}
						{missingItems.slice(0, 5).map((entry) => (
							<ActivityRow
								key={entry.id}
								entry={entry}
								icon={<Layers aria-hidden />}
								iconClass="text-(--ancharr-purple)"
								inspect={inspect}
							/>
						))}
						{healthAlerts.map((entry) => (
							<ActivityRow
								key={entry.id}
								entry={entry}
								icon={<AlertTriangle aria-hidden />}
								iconClass="text-(--ancharr-warning)"
								inspect={inspect}
								subtitle={entry.item.detail || entry.item.status}
							/>
						))}
					</div>
				)}
			</section>

			<SourceStatusList
				sources={combinedSources}
				isAdmin={model.isAdmin}
				manage={manage}
			/>

			{services.length > 0 && (
				<section
					className="hub-card space-y-3"
					aria-label="Recorded media services"
				>
					<header className="flex items-center justify-between gap-2">
						<h2 className="hub-heading">Media services</h2>
						<span className="hub-caption">
							{services.length} recorded in the knowledge base
						</span>
					</header>
					<div className="service-grid all">
						{services.map((service) => (
							<ServiceTile
								key={service.id}
								service={service}
								sample={false}
								select={onSelectService}
							/>
						))}
					</div>
				</section>
			)}
		</div>
	);
}

const DOWNLOAD_ACTION = "download_control_transfer";
const ACTIONS_PATH = "/api/actions";
const PROVIDERS_PATH = "/api/providers";

export interface DownloadControlConnection {
	providerId: string;
	providerName: string;
	driver: "sabnzbd" | "nzbget";
	controlsEnabled: boolean;
	lastCheck: "ok" | "failed" | "unchecked";
	checkedAt: string | null;
}

export interface DownloadControlJob {
	id: string;
	action: string;
	actor: string;
	target: string;
	status: string;
	planHash: string;
	createdAt: string;
	expiresAt: string;
	canReject?: boolean;
	input: {
		providerId?: string;
		transferId?: string;
		operation?: DownloadOperation;
	};
	result: {
		applied?: string;
		observed?: string;
		verifiedAt?: string;
	} | null;
	steps: { name: string; status: string; createdAt: string }[];
}

export interface DownloadControlSnapshot {
	connections: DownloadControlConnection[];
	jobs: DownloadControlJob[];
}

const downloadActors: Record<string, string> = {
	// Every signed-in administrator is "ui" in the journal, so it never says it was you.
	ui: "an administrator",
	"hub-ai": "Hub AI",
	mcp: "an agent key",
};

const activityActor = (actor: string): string =>
	downloadActors[actor] ?? "another actor";

function downloadNeverSent(job: DownloadControlJob): boolean {
	if (["pending", "stale", "expired"].includes(job.status)) return true;
	return (
		job.status === "failed" && !job.steps.some((step) => step.name === "apply")
	);
}

function downloadActivityAt(job: DownloadControlJob): string {
	return (
		job.result?.verifiedAt ??
		job.steps.find((step) => step.name === "apply")?.createdAt ??
		job.createdAt
	);
}

function downloadActivityTitle(job: DownloadControlJob): string {
	const operation = job.input.operation === "resume" ? "Resume" : "Pause";
	if (job.status === "succeeded")
		return operation === "Resume" ? "Transfer resumed" : "Transfer paused";
	if (job.status === "failed") return `${operation} failed`;
	return `${operation} outcome unconfirmed`;
}

interface DownloadControlController {
	connections: DownloadControlConnection[];
	jobs: DownloadControlJob[];
	busy: boolean;
	failed: boolean;
	mutating: boolean;
	notice: string;
	plan?: DownloadControlJob;
	done?: DownloadControlJob;
	setPlan: (job?: DownloadControlJob) => void;
	setDone: (job?: DownloadControlJob) => void;
	refresh: () => Promise<void>;
	toggleAccess: (providerId: string, enabled: boolean) => Promise<void>;
	propose: (
		providerId: string,
		transferId: string,
		operation: DownloadOperation,
	) => Promise<void>;
	confirm: (job: DownloadControlJob) => Promise<void>;
	dismiss: (job: DownloadControlJob) => Promise<void>;
}

/** Signed-in Downloads screen (offline screens 21–22 & 43–44) with policy-guarded admin controls. */
export function DownloadsView({
	model,
	userId,
	onUnauthorized,
	inspect,
	manage,
	onOpenRequests,
	initialId,
	now = Date.now(),
}: {
	model: MediaConnectionsModel;
	userId?: string;
	onUnauthorized?: () => void;
	inspect: Inspect;
	manage?: () => void;
	onOpenRequests: () => void;
	/** The transfer the user came from; the first one when it is gone. */
	initialId?: string;
	now?: number;
}) {
	if (model.isAdmin && onUnauthorized && !model.sample) {
		return (
			<AdminDownloadsView
				model={model}
				userId={userId}
				onUnauthorized={onUnauthorized}
				inspect={inspect}
				manage={manage}
				onOpenRequests={onOpenRequests}
				initialId={initialId}
				now={now}
			/>
		);
	}
	return (
		<DownloadsViewBody
			model={model}
			inspect={inspect}
			manage={manage}
			onOpenRequests={onOpenRequests}
			initialId={initialId}
			now={now}
		/>
	);
}

function AdminDownloadsView({
	model,
	userId,
	onUnauthorized,
	inspect,
	manage,
	onOpenRequests,
	initialId,
	now,
}: {
	model: MediaConnectionsModel;
	userId?: string;
	onUnauthorized: () => void;
	inspect: Inspect;
	manage?: () => void;
	onOpenRequests: () => void;
	initialId?: string;
	now: number;
}) {
	const queryClient = useQueryClient();
	const queryKey = downloadsControlQueryKey(userId);
	const [plan, setPlan] = useState<DownloadControlJob>();
	const [done, setDone] = useState<DownloadControlJob>();
	const [mutating, setMutating] = useState(false);
	const [notice, setNotice] = useState("");
	const [polledProviders, setPolledProviders] = useState<
		Record<string, Provider>
	>({});
	const online = useOnlineStatus();

	const query = useQuery<DownloadControlSnapshot, unknown>({
		queryKey,
		enabled: online,
		retry: false,
		refetchOnWindowFocus: false,
		queryFn: async ({ signal }) => {
			try {
				const [list, catalog] = await Promise.all([
					sessionRequest<{
						result: { connections: DownloadControlConnection[] };
					}>(
						ACTIONS_PATH,
						{ action: "downloads_list_transfers", input: {} },
						signal,
					),
					sessionRequest<{ jobs: DownloadControlJob[] }>(
						ACTIONS_PATH,
						undefined,
						signal,
					),
				]);
				return {
					connections: list.result.connections,
					jobs: catalog.jobs.filter((job) => job.action === DOWNLOAD_ACTION),
				};
			} catch (error) {
				if (error instanceof Response && error.status === 401) {
					queryClient.removeQueries({ queryKey: downloadsControlQueryRoot });
					onUnauthorized();
				}
				throw error;
			}
		},
	});

	function fail(error: unknown, message: string) {
		if (error instanceof Response && error.status === 401) {
			queryClient.removeQueries({ queryKey: downloadsControlQueryRoot });
			onUnauthorized();
		} else {
			setNotice(message);
		}
	}

	async function run<T>(work: () => Promise<T>, message: string) {
		setMutating(true);
		setNotice("");
		try {
			return await work();
		} catch (error) {
			fail(error, message);
		} finally {
			setMutating(false);
		}
	}

	const controller: DownloadControlController = {
		connections: query.data?.connections ?? [],
		jobs: query.data?.jobs ?? [],
		busy: mutating || query.isFetching || !online,
		failed: query.isError,
		mutating,
		notice,
		plan,
		done,
		setPlan,
		setDone,
		async refresh() {
			if (!online) return;
			setNotice("");
			await Promise.all([
				query.refetch(),
				queryClient.invalidateQueries({ queryKey: providersQueryRoot }),
			]);
		},
		async toggleAccess(providerId, enabled) {
			if (!online) return;
			await run(
				() =>
					sessionRequest(ACTIONS_PATH, {
						downloadAccess: { providerId, enabled },
					}),
				"Could not change download controls for this connection.",
			);
			await query.refetch();
		},
		async propose(providerId, transferId, operation) {
			if (!online) return;
			const result = await run(
				() =>
					sessionRequest<{ job: DownloadControlJob }>(ACTIONS_PATH, {
						action: DOWNLOAD_ACTION,
						input: { providerId, transferId, operation },
					}),
				"Could not prepare this download change. Select Check in Connections and try again.",
			);
			if (result) {
				setPlan(result.job);
				await query.refetch();
			}
		},
		async dismiss(job) {
			if (!online) return;
			const result = await run(
				() =>
					sessionRequest<{ job: DownloadControlJob }>(ACTIONS_PATH, {
						reject: job.id,
						planHash: job.planHash,
					}),
				"Could not dismiss this proposal. Refresh and check its current status.",
			);
			if (result) {
				if (plan?.id === job.id) setPlan(undefined);
				setNotice("Proposal dismissed. Nothing was sent to the downloader.");
				await query.refetch();
			}
		},
		async confirm(job) {
			if (!online) return;
			setMutating(true);
			setNotice("");
			let result: { job: DownloadControlJob } | undefined;
			try {
				try {
					result = await sessionRequest<{ job: DownloadControlJob }>(
						ACTIONS_PATH,
						{
							approve: job.id,
							planHash: job.planHash,
						},
					);
				} catch (error) {
					if (error instanceof Response && error.status === 401) {
						queryClient.removeQueries({ queryKey: downloadsControlQueryRoot });
						onUnauthorized();
						return;
					}
				}
				setPlan(undefined);
				if (result) setDone(result.job);
				let refetched = await query.refetch();
				const settledJob =
					result?.job ??
					refetched.data?.jobs.find((entry) => entry.id === job.id);
				const providerId = settledJob?.input.providerId ?? job.input.providerId;
				const writeSettled = Boolean(
					settledJob &&
						settledJob.status !== "running" &&
						!downloadNeverSent(settledJob),
				);
				if (writeSettled && providerId) {
					const providerName =
						query.data?.connections.find((c) => c.providerId === providerId)
							?.providerName ??
						model.providers.find((p) => p.id === providerId)?.name ??
						"the downloader";
					let checkOk = false;
					try {
						const polled = await sessionRequest<{
							provider: Provider;
							reading: Reading;
						}>(PROVIDERS_PATH, { action: "poll", id: providerId });
						if (polled.reading?.ok) {
							checkOk = true;
							const updatedProvider: Provider = {
								...polled.provider,
								reading: polled.reading,
							};
							setPolledProviders((prev) => ({
								...prev,
								[updatedProvider.id]: updatedProvider,
							}));
							queryClient.setQueriesData<{ providers?: Provider[] }>(
								{ queryKey: providersQueryRoot },
								(current) =>
									current?.providers
										? {
												...current,
												providers: current.providers.map((item) =>
													item.id === updatedProvider.id
														? updatedProvider
														: item,
												),
											}
										: current,
							);
							await queryClient.invalidateQueries({
								queryKey: providersQueryRoot,
							});
							refetched = await query.refetch();
						}
					} catch (error) {
						if (error instanceof Response && error.status === 401) {
							queryClient.removeQueries({
								queryKey: downloadsControlQueryRoot,
							});
							queryClient.removeQueries({ queryKey: providersQueryRoot });
							onUnauthorized();
							return;
						}
					}
					if (!checkOk && result) {
						setNotice(
							`Could not refresh ${providerName}; the list shown is from an older check.`,
						);
					}
				} else {
					void queryClient.invalidateQueries({ queryKey: providersQueryRoot });
				}
				const after = refetched.data?.jobs;
				if (!result) {
					const current = after?.find((entry) => entry.id === job.id);
					setNotice(
						current && downloadNeverSent(current)
							? "Ancharr did not send this change. The plan changed or expired, or the downloader could not be rechecked. Review the transfer again."
							: "Outcome unknown. Open your download client to check this transfer before trying again. Ancharr will not retry.",
					);
				}
			} finally {
				setMutating(false);
			}
		},
	};

	const effectiveModel: MediaConnectionsModel =
		Object.keys(polledProviders).length === 0
			? model
			: {
					...model,
					providers: model.providers.map((provider) => {
						const polled = polledProviders[provider.id];
						if (!polled) return provider;
						const modelTime = provider.reading?.checkedAt ?? provider.updatedAt;
						const polledTime = polled.reading?.checkedAt ?? polled.updatedAt;
						return polledTime >= modelTime ? polled : provider;
					}),
				};

	return (
		<DownloadsViewBody
			model={effectiveModel}
			control={controller}
			inspect={inspect}
			manage={manage}
			onOpenRequests={onOpenRequests}
			initialId={initialId}
			now={now}
		/>
	);
}

function DownloadsViewBody({
	model,
	control,
	inspect,
	manage,
	onOpenRequests,
	initialId,
	now = Date.now(),
}: {
	model: MediaConnectionsModel;
	control?: DownloadControlController;
	inspect: Inspect;
	manage?: () => void;
	onOpenRequests: () => void;
	initialId?: string;
	now?: number;
}) {
	const { sources, transfers, reported, queueSummaries } = collectDownloads(
		model.providers,
		now,
	);
	const queueHistory = collectQueueHistory(model.providers, now);
	const { sources: requestSources, requests: pendingRequests } =
		collectPendingRequests(model.providers, now);
	const [selectedId, setSelectedId] = useState(initialId);
	const selected =
		transfers.find((entry) => entry.id === selectedId) ?? transfers[0];
	const compact = useMediaQuery(COMPACT_QUEUE);
	const queue = useQueueSearch(transfers.map(downloadQueueRow));

	if (model.failed) {
		return (
			<section className="hub-card space-y-2" role="alert">
				<h2 className="hub-heading">Download queue unavailable</h2>
				<p className="hub-caption">
					{model.notice ||
						"Could not load saved connections from Ancharr. No download state is available."}
				</p>
			</section>
		);
	}

	if (model.busy && sources.length === 0) {
		return (
			<section className="hub-card" aria-busy="true" aria-live="polite">
				<p className="hub-caption">Loading saved downloader connections…</p>
			</section>
		);
	}

	const enabledByProvider = new Map(
		(control?.connections ?? []).map((conn) => [
			conn.providerId,
			conn.controlsEnabled,
		]),
	);

	const jobLabel = (job: DownloadControlJob) => {
		const matched = transfers.find(
			(entry) =>
				entry.provider.id === job.input.providerId &&
				extractDownloadTransferId(entry.provider.driver, entry.item.id) ===
					job.input.transferId,
		);
		return (
			matched?.item.name ?? `Transfer ${job.input.transferId ?? ""}`.trim()
		);
	};

	const jobConnectionName = (job: DownloadControlJob) =>
		control?.connections.find((c) => c.providerId === job.input.providerId)
			?.providerName ??
		model.providers.find((p) => p.id === job.input.providerId)?.name ??
		"Download client";

	if (control?.done) {
		const job = control.done;
		const op = job.input.operation === "resume" ? "resume" : "pause";
		const verified = job.status === "succeeded";
		const sent = job.steps.find(
			(step) => step.name === "apply" && step.status !== "running",
		)?.status;
		const title = verified
			? op === "resume"
				? "Transfer resumed"
				: "Transfer paused"
			: job.status === "failed"
				? "Transfer not changed"
				: "Outcome not confirmed";
		const steps: [string, string, boolean | null][] = [
			["Confirmed by you", "Ancharr", true],
			[
				sent === "accepted"
					? `Sent to ${jobConnectionName(job)}`
					: sent === "rejected"
						? `${jobConnectionName(job)} refused the change`
						: `No reply from ${jobConnectionName(job)}`,
				"Not retried",
				sent === "accepted" ? true : sent === "rejected" ? false : null,
			],
			[
				verified
					? `Verified in ${jobConnectionName(job)}`
					: `Downloader reports ${job.result?.observed ?? "unknown"}`,
				job.result?.verifiedAt
					? new Date(job.result.verifiedAt).toLocaleTimeString()
					: "Not read back",
				verified ? true : null,
			],
		];
		return (
			<section
				className="media-review-grid"
				aria-live="polite"
				aria-label={title}
			>
				<div className="space-y-3">
					<span
						className={
							verified
								? "hub-icon text-primary"
								: "hub-icon text-(--ancharr-warning)"
						}
					>
						{verified ? (
							<Check aria-hidden />
						) : job.status === "failed" ? (
							<X aria-hidden />
						) : (
							<CircleHelp aria-hidden />
						)}
					</span>
					<h2 className="hub-heading">{title}</h2>
					<p className="hub-caption">{jobLabel(job)}</p>
					{!verified && (
						<p className="text-sm text-(--ancharr-secondary)">
							Open your download client to confirm the transfer state before
							trying again. Ancharr will not retry automatically.
						</p>
					)}
					{control.notice && (
						<output className="block text-sm text-(--ancharr-warning)">
							{control.notice}
						</output>
					)}
				</div>
				<div className="hub-card space-y-4">
					<ol className="space-y-3">
						{steps.map(([stepLabel, detail, ok]) => (
							<li key={stepLabel} className="flex items-center gap-3">
								<span
									className={
										ok === false
											? "text-(--ancharr-warning)"
											: ok
												? "text-primary"
												: "text-(--ancharr-secondary)"
									}
								>
									{ok === false ? (
										<X aria-hidden />
									) : ok ? (
										<Check aria-hidden />
									) : (
										<CircleHelp aria-hidden />
									)}
								</span>
								<span>
									<strong className="block">{stepLabel}</strong>
									<span className="hub-caption">{detail}</span>
								</span>
							</li>
						))}
					</ol>
					<Button
						className="h-11 w-full"
						onClick={() => control.setDone(undefined)}
					>
						Back to downloads
					</Button>
				</div>
			</section>
		);
	}

	if (control?.plan) {
		const job = control.plan;
		const op = job.input.operation === "resume" ? "resume" : "pause";
		return (
			<section
				className="media-review-grid"
				aria-live="polite"
				aria-label="Confirm download control"
			>
				<div className="space-y-3">
					<span className="hub-icon text-(--ancharr-warning)">
						{op === "resume" ? <Play aria-hidden /> : <Pause aria-hidden />}
					</span>
					<h2 className="hub-heading">
						{op === "resume" ? "Confirm resume" : "Confirm pause"}
					</h2>
					<p className="text-sm text-(--ancharr-secondary)">
						Ancharr rechecks this transfer live in {jobConnectionName(job)},
						sends this single change, and reads the state back. It never retries
						automatically.
					</p>
				</div>
				<div className="hub-card space-y-4">
					<dl className="divide-y text-sm">
						{[
							["Transfer", jobLabel(job)],
							["Connection", jobConnectionName(job)],
							[
								"Action",
								op === "resume" ? "Resume transfer" : "Pause transfer",
							],
							["Proposed by", activityActor(job.actor)],
							["Expires", new Date(job.expiresAt).toLocaleTimeString()],
							["Plan", job.planHash.slice(0, 12)],
						].map(([term, value]) => (
							<div key={term} className="flex justify-between gap-4 py-3">
								<dt className="hub-caption">{term}</dt>
								<dd className="text-right">{value}</dd>
							</div>
						))}
					</dl>
					{control.mutating && (
						<output className="hub-caption block">
							Rechecking and sending to downloader…
						</output>
					)}
					<OfflineReadOnlyNotice message="Download transfer controls are disabled while offline." />
					<Button
						className="h-11 w-full"
						disabled={control.busy}
						onClick={() => void control.confirm(job)}
					>
						{op === "resume" ? <Play aria-hidden /> : <Pause aria-hidden />}
						{op === "resume" ? "Resume transfer" : "Pause transfer"}
					</Button>
					{job.canReject && (
						<Button
							variant="secondary"
							className="h-11 w-full"
							disabled={control.busy}
							onClick={() => void control.dismiss(job)}
						>
							<Trash2 aria-hidden />
							Dismiss proposal
						</Button>
					)}
					<Button
						variant="ghost"
						className="h-11 w-full"
						disabled={control.busy}
						onClick={() => control.setPlan(undefined)}
					>
						Decide later
					</Button>
				</div>
			</section>
		);
	}

	const capabilityFor = (entry: TransferEntry) => {
		const transferId = extractDownloadTransferId(
			entry.provider.driver,
			entry.item.id,
		);
		return {
			transferId,
			capability: transferControlCapability(entry.provider, model.isAdmin, {
				controlsEnabled: enabledByProvider.get(entry.provider.id) === true,
				controlsUnavailable: control?.failed === true,
				status: entry.item.status,
				transferId,
			}),
		};
	};

	const selectedMeta = selected ? capabilityFor(selected) : undefined;
	const selectedPath = selected ? transferPath(selected, reported) : [];
	const selectedActionReady = Boolean(
		selectedMeta?.capability.supported &&
			control &&
			!control.failed &&
			selectedMeta.transferId,
	);
	const transferRows = transfers.map((entry) => {
		const { transferId, capability } = capabilityFor(entry);
		const actionReady =
			capability.supported &&
			Boolean(control) &&
			!control?.failed &&
			Boolean(transferId);
		return { entry, transferId, capability, actionReady };
	});
	const hasControllableTransfers = transferRows.some((row) => row.actionReady);
	const visibleRows = transferRows.filter(({ entry }) => queue.shown(entry.id));
	/** Pause or Resume for one transfer, where the admin may propose it. */
	const actionFor = ({
		entry,
		transferId,
		capability,
		actionReady,
	}: (typeof transferRows)[number]) =>
		actionReady && capability.supported && transferId ? (
			<Button
				type="button"
				variant="secondary"
				className="min-h-11 min-w-11"
				disabled={Boolean(control?.busy)}
				title={capability.reason}
				aria-label={`${capability.operation === "resume" ? "Resume" : "Pause"} ${entry.item.name}`}
				onClick={() => {
					void control?.propose(
						entry.provider.id,
						transferId,
						capability.operation,
					);
				}}
			>
				{capability.operation === "resume" ? (
					<Play aria-hidden />
				) : (
					<Pause aria-hidden />
				)}
				<span className="hidden sm:inline">
					{capability.operation === "resume" ? "Resume" : "Pause"}
				</span>
			</Button>
		) : null;
	const pendingJobs = (control?.jobs ?? []).filter(
		(job) => job.status === "pending",
	);
	const unknownJobs = (control?.jobs ?? []).filter(
		(job) => job.status === "running" || job.status === "unverified",
	);
	const journalActions = (control?.jobs ?? []).filter((job) =>
		job.steps.some((step) => step.name === "apply"),
	);
	const activityJobs = journalActions.slice(0, 5);
	const selectedActivity = selected
		? journalActions.find(
				(job) =>
					job.input.providerId === selected.provider.id &&
					extractDownloadTransferId(
						selected.provider.driver,
						selected.item.id,
					) === job.input.transferId,
			)
		: undefined;

	return (
		<div className="space-y-5">
			<OfflineReadOnlyNotice message="Download transfer pause, resume, and control toggles are disabled while offline." />
			{control?.failed && (
				<section className="hub-card space-y-2" role="alert">
					<h3 className="hub-heading">Download controls unavailable</h3>
					<p className="hub-caption">
						Could not load download control settings or pending proposals from
						Ancharr. Saved readings remain visible below; select Refresh or sign
						in again to retry.
					</p>
				</section>
			)}

			{control?.notice && (
				<output className="hub-card block text-sm text-(--ancharr-warning)">
					{control.notice}
				</output>
			)}

			{unknownJobs.map((job) => (
				<output
					key={job.id}
					className="hub-card block text-sm text-(--ancharr-warning)"
				>
					{jobLabel(job)}: outcome not confirmed. Open {jobConnectionName(job)}{" "}
					to check it. Ancharr will not retry.
				</output>
			))}

			{pendingJobs.map((job) => (
				<div
					key={job.id}
					className="hub-card flex flex-wrap items-center justify-between gap-3"
				>
					<span>
						<strong>{jobLabel(job)}</strong>
						<span className="hub-caption block">
							{job.input.operation === "resume" ? "Resume" : "Pause"} proposed
							by {activityActor(job.actor)} · Expires{" "}
							{new Date(job.expiresAt).toLocaleTimeString()}
						</span>
					</span>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="secondary"
							className="min-h-11"
							disabled={control?.busy}
							onClick={() => control?.setPlan(job)}
						>
							Review plan
						</Button>
						{job.canReject && (
							<Button
								variant="ghost"
								className="min-h-11"
								disabled={control?.busy}
								onClick={() => void control?.dismiss(job)}
							>
								Dismiss
							</Button>
						)}
					</div>
				</div>
			))}

			{control && !control.failed && control.connections.length > 0 && (
				<section className="space-y-3" aria-label="Download control opt-in">
					{control.connections.map((conn) => (
						<div
							key={conn.providerId}
							className="hub-card flex flex-wrap items-center justify-between gap-4"
						>
							<div className="min-w-0 space-y-1">
								<strong id={`downloads-access-${conn.providerId}`}>
									Allow download controls · {conn.providerName}
								</strong>
								<span className="hub-caption block">
									Off by default. Lets admins propose single-transfer pause or
									resume for {driverLabels[conn.driver]}; turns off again if the
									address or credentials change.
								</span>
							</div>
							<Switch
								aria-labelledby={`downloads-access-${conn.providerId}`}
								checked={conn.controlsEnabled}
								disabled={control.busy}
								onCheckedChange={(enabled) =>
									void control.toggleAccess(conn.providerId, enabled)
								}
							/>
						</div>
					))}
				</section>
			)}

			<section className="hub-queue" aria-labelledby="downloads-queue-heading">
				<header className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 id="downloads-queue-heading" className="hub-heading">
							Download queue
						</h2>
						<p className="hub-caption">
							{model.isAdmin
								? "From the last check of each connection"
								: "From the last check of each connection"}
						</p>
					</div>
					<div className="flex items-center gap-2">
						{control && (
							<Button
								variant="ghost"
								className="min-h-11"
								disabled={control.busy}
								onClick={() => void control.refresh()}
							>
								<RefreshCw aria-hidden /> Refresh
							</Button>
						)}
						<span className="hub-caption">
							{transfers.length} {transfers.length === 1 ? "item" : "items"}
						</span>
					</div>
				</header>

				<p className="smart-reading-note mb-4" role="note">
					{model.isAdmin
						? "Ancharr can pause and resume downloads in SABnzbd and NZBGet once you allow it above. You confirm every change."
						: "Read-only view from the last check. Transfer controls are unavailable."}
				</p>

				{sources.length === 0 ? (
					<div className="space-y-3 py-2">
						<p className="hub-caption">
							{model.isAdmin
								? "No SABnzbd, NZBGet, qBittorrent, Radarr, Sonarr or Lidarr source is connected yet. Open Connections to connect one and run Check."
								: "No download app is connected yet."}
						</p>
						{model.isAdmin && manage && (
							<Button variant="outline" className="h-11" onClick={manage}>
								Open Connections
							</Button>
						)}
					</div>
				) : transfers.length === 0 ? (
					<div className="space-y-2 py-2">
						<p className="hub-caption">
							{sources.some(
								({ health }) =>
									health.state === "ok" || health.state === "stale",
							)
								? "No active or queued transfers in the last check."
								: "Queue state is unknown until a downloader or *arr check succeeds."}
						</p>
					</div>
				) : (
					<>
						{queue.controls}
						{compact ? (
							<QueueCards
								aria-labelledby="downloads-queue-heading"
								cards={visibleRows.map((row) => {
									const { entry } = row;
									return {
										id: entry.id,
										name: entry.item.name,
										source: `${entry.provider.name} · ${driverLabels[entry.provider.driver]}`,
										progress: entry.item.progress,
										color: transferMeterColor(entry),
										status: entry.item.status,
										timeLeft: entry.item.labels?.timeLeft,
										detail: entry.item.detail,
										warn:
											entry.transferState === "paused" ||
											entry.transferState === "warning",
										stale: entry.stale,
										pressed: selected?.id === entry.id,
										open: () => setSelectedId(entry.id),
										action: actionFor(row),
									};
								})}
							/>
						) : (
							<table
								className="hub-list"
								aria-labelledby="downloads-queue-heading"
							>
								<thead className="contents">
									<tr className="queue-line queue-head">
										<th scope="col">Title</th>
										<th scope="col">Source</th>
										<th scope="col">Progress</th>
										<th scope="col">Status</th>
										<th scope="col">
											{hasControllableTransfers ? "Control" : ""}
										</th>
									</tr>
								</thead>
								<tbody className="contents">
									{visibleRows.map((row) => {
										const { entry } = row;
										const isSelected = selected?.id === entry.id;
										const isPaused = entry.transferState === "paused";
										const color = transferMeterColor(entry);
										return (
											<tr
												key={entry.id}
												className="queue-line"
												data-selected={isSelected ? "true" : undefined}
											>
												<td className="contents">
													<button
														type="button"
														className="hub-row"
														aria-pressed={isSelected}
														onClick={() => setSelectedId(entry.id)}
													>
														<span
															className="hub-icon hidden @min-[860px]:grid"
															style={{ color }}
														>
															<Download aria-hidden />
														</span>
														<span className="min-w-0">
															<strong className="block wrap-anywhere">
																{entry.item.name}
															</strong>
															<span className="hub-caption block wrap-anywhere @min-[860px]:hidden">
																{entry.provider.name} ·{" "}
																{driverLabels[entry.provider.driver]}
															</span>
															{entry.stale && (
																<span className="hub-status warn mt-1">
																	Out of date
																</span>
															)}
														</span>
													</button>
												</td>
												<td className="hidden truncate @min-[860px]:block">
													{entry.provider.name}
												</td>
												<td className="queue-progress">
													{entry.item.progress !== undefined ? (
														<>
															<Meter
																percent={entry.item.progress}
																color={color}
															/>
															<span>{entry.item.progress}%</span>
														</>
													) : (
														<span className="hub-caption">Not reported</span>
													)}
												</td>
												<td
													className={
														isPaused || entry.transferState === "warning"
															? "queue-status text-(--ancharr-warning)"
															: "queue-status"
													}
												>
													<span className="block">{entry.item.status}</span>
													{entry.item.labels?.timeLeft && (
														<span className="hub-caption block">
															{entry.item.labels.timeLeft}
														</span>
													)}
													{entry.item.detail && (
														<span className="hub-caption block wrap-anywhere">
															{entry.item.detail}
														</span>
													)}
												</td>
												<td className="contents">{actionFor(row)}</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						)}
						{queue.none}
					</>
				)}
			</section>

			{selected && selectedMeta && (
				<section
					className="hub-card space-y-3"
					aria-label={`Transfer details for ${selected.item.name}`}
				>
					<div className="flex flex-wrap items-start justify-between gap-3">
						<div className="min-w-0">
							<h3 className="hub-heading wrap-anywhere">
								{selected.item.name}
							</h3>
							<p className="hub-caption mt-1">
								{selected.provider.name} ·{" "}
								{driverLabels[selected.provider.driver]} ·{" "}
								{selected.item.status}
							</p>
						</div>
						<div className="flex flex-wrap items-center gap-2">
							{selected.stale && (
								<span className="hub-status warn">Reading out of date</span>
							)}
							<Button
								type="button"
								variant="outline"
								className="h-11"
								onClick={() =>
									inspect(selected.item.name, [
										...entryFields(selected),
										["Pause / Resume", selectedMeta.capability.reason],
									])
								}
							>
								Inspect details
							</Button>
						</div>
					</div>
					{selectedPath.length > 1 && (
						<nav aria-label="Transfer path" className="space-y-2">
							<ol className="flex flex-wrap items-center gap-x-2 gap-y-3">
								{selectedPath.map((segment, index) => (
									<li
										key={segment.role}
										className="flex min-w-0 items-center gap-2"
									>
										{index > 0 && <span aria-hidden>→</span>}
										<span className="min-w-0">
											<span className="hub-caption block">{segment.role}</span>
											<strong className="block wrap-anywhere text-sm font-medium">
												{segment.value}
											</strong>
										</span>
									</li>
								))}
							</ol>
							{selectedPath[0].role === "Manager" &&
								selectedPath[1]?.role === "Download app" && (
									<p className="hub-caption">Matched by download ID</p>
								)}
						</nav>
					)}
					{selected.item.progress !== undefined ? (
						<div className="flex items-center gap-3 text-sm">
							<Meter
								percent={selected.item.progress}
								color={transferMeterColor(selected)}
							/>
							<span className="shrink-0 font-medium">
								{selected.item.progress}%
							</span>
						</div>
					) : (
						<p className="hub-caption">Progress percentage not reported.</p>
					)}
					{selected.item.labels?.size && (
						<p className="text-sm text-(--ancharr-secondary)">
							{selected.item.labels.size}
						</p>
					)}
					{selected.item.labels?.timeLeft && (
						<p className="text-sm text-(--ancharr-secondary)">
							{selected.item.labels.timeLeft}
						</p>
					)}
					{selected.item.detail && (
						<p className="text-sm text-(--ancharr-secondary)">
							{selected.item.detail}
						</p>
					)}
					{selected.transferState === "paused" &&
						selectedActivity?.status === "succeeded" &&
						selectedActivity.input.operation === "pause" && (
							<p className="text-sm text-(--ancharr-secondary)">
								Last paused in Ancharr by{" "}
								{activityActor(selectedActivity.actor)}.
							</p>
						)}
					{!selectedActionReady && (
						<p className="text-sm text-(--ancharr-secondary)">
							{selectedMeta.capability.reason}
						</p>
					)}
					<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
						<time dateTime={selected.checkedAt}>
							Checked {new Date(selected.checkedAt).toLocaleString()}
						</time>
						{selectedActionReady && (
							<span>{selectedMeta.capability.reason}</span>
						)}
					</div>
				</section>
			)}

			{(activityJobs.length > 0 || queueHistory.length > 0) && (
				<section
					className="hub-card space-y-3"
					aria-labelledby="queue-activity-heading"
				>
					<h3 id="queue-activity-heading" className="hub-heading">
						Queue activity
					</h3>
					<ul className="divide-y">
						{queueHistory.slice(0, 10).map((entry) => {
							const at = entry.item.labels?.at;
							if (!at) return null;
							const imported = entry.item.status === "Library import complete";
							return (
								<li
									key={entry.id}
									className="flex items-start gap-3 py-3 first:pt-0 last:pb-0"
								>
									<span className="hub-icon text-primary">
										{imported ? (
											<Check aria-hidden />
										) : (
											<Download aria-hidden />
										)}
									</span>
									<div className="min-w-0">
										<strong className="block font-medium">
											{entry.item.status}
										</strong>
										<p className="hub-caption wrap-anywhere">
											{entry.item.name} · {entry.provider.name}
										</p>
										<time className="hub-caption block" dateTime={at}>
											{relativeTime(at, now)}
										</time>
									</div>
								</li>
							);
						})}
						{activityJobs.map((job) => {
							const at = downloadActivityAt(job);
							return (
								<li
									key={job.id}
									className="flex items-start gap-3 py-3 first:pt-0 last:pb-0"
								>
									<span
										className={
											job.status === "succeeded" &&
											job.input.operation === "resume"
												? "hub-icon text-primary"
												: "hub-icon text-(--ancharr-warning)"
										}
									>
										{job.input.operation === "resume" ? (
											<Play aria-hidden />
										) : (
											<Pause aria-hidden />
										)}
									</span>
									<div className="min-w-0">
										<strong className="block font-medium">
											{downloadActivityTitle(job)}
										</strong>
										<p className="hub-caption wrap-anywhere">
											{`${jobLabel(job)} · by ${activityActor(job.actor)}`}
										</p>
										<time className="hub-caption block" dateTime={at}>
											{relativeTime(at, now)}
										</time>
									</div>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			{queueSummaries.length > 0 && (
				<section className="hub-card space-y-3" aria-label="Downloader status">
					<h3 className="hub-heading">Downloader status</h3>
					<div className="divide-y">
						{queueSummaries.map((entry) => (
							<button
								key={entry.id}
								type="button"
								className="hub-row w-full justify-between py-3"
								onClick={() => inspect(entry.item.name, entryFields(entry))}
							>
								<span className="min-w-0">
									<strong className="block">
										{entry.provider.name} · {entry.item.status}
									</strong>
									<span className="hub-caption block">
										{entry.item.detail || driverLabels[entry.provider.driver]}
									</span>
								</span>
								<time
									className="hub-caption shrink-0"
									dateTime={entry.checkedAt}
								>
									{new Date(entry.checkedAt).toLocaleTimeString()}
								</time>
							</button>
						))}
					</div>
				</section>
			)}

			<SourceStatusList
				sources={sources}
				isAdmin={model.isAdmin}
				manage={manage}
			/>

			<section
				className="hub-card flex flex-wrap items-center justify-between gap-3"
				aria-label="Media requests handoff"
			>
				<div>
					<h3 className="hub-heading">Media requests</h3>
					<p className="hub-caption">
						{requestSources.length === 0
							? "Overseerr is not connected yet."
							: `${pendingRequests.length} pending ${pendingRequests.length === 1 ? "request" : "requests"} in the last check.`}
					</p>
				</div>
				<Button variant="outline" className="h-11" onClick={onOpenRequests}>
					{model.isAdmin ? "Review requests" : "View requests"}
					<ChevronRight aria-hidden />
				</Button>
			</section>
		</div>
	);
}

/** Read-only Overseerr request list for signed-in non-admin members. Never calls /api/actions. */
export function MemberRequestsView({
	model,
	inspect,
	onOpenDownloads,
	now = Date.now(),
}: {
	model: MediaConnectionsModel;
	inspect: Inspect;
	onOpenDownloads: () => void;
	now?: number;
}) {
	const { sources, requests } = collectPendingRequests(model.providers, now);

	if (model.failed) {
		return (
			<section className="hub-card space-y-2" role="alert">
				<h2 className="hub-heading">Media requests unavailable</h2>
				<p className="hub-caption">
					{model.notice ||
						"Could not load saved connections from Ancharr. No request state is available."}
				</p>
			</section>
		);
	}

	if (model.busy && sources.length === 0) {
		return (
			<section className="hub-card" aria-busy="true" aria-live="polite">
				<p className="hub-caption">Loading saved Overseerr connections…</p>
			</section>
		);
	}

	return (
		<section className="space-y-4" aria-labelledby="member-requests-heading">
			<header className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 id="member-requests-heading" className="hub-heading">
						Media requests
					</h2>
					<p className="hub-caption">
						{sources.length === 0
							? "Overseerr is not connected"
							: `${requests.length} pending · Read only`}
					</p>
				</div>
				<Button variant="outline" className="h-11" onClick={onOpenDownloads}>
					View downloads
				</Button>
			</header>

			<p className="smart-reading-note flex items-start gap-2" role="note">
				<Info aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
				<span>
					Read-only view. Only administrators can enable request reviews or
					approve and decline Overseerr requests.
				</span>
			</p>

			<SourceStatusList sources={sources} isAdmin={false} />

			{sources.length === 0 ? (
				<p className="hub-card hub-caption">
					No Overseerr connection is configured yet.
				</p>
			) : requests.length === 0 ? (
				<p className="hub-card hub-caption">
					{sources.some(
						({ health }) => health.state === "ok" || health.state === "stale",
					)
						? "No pending requests in the last check."
						: "Request state is unknown until an Overseerr check succeeds."}
				</p>
			) : (
				requests.map((entry) => (
					<article key={entry.id} className="hub-card space-y-4">
						<div className="flex items-center justify-between gap-3 border-b pb-3">
							<div className="flex min-w-0 items-center gap-3">
								<span className="hub-icon text-(--ancharr-warning)">
									<Clapperboard aria-hidden />
								</span>
								<span className="min-w-0">
									<strong className="block wrap-anywhere">
										{entry.item.name}
									</strong>
									<span className="hub-caption block wrap-anywhere">
										{entry.item.detail || entry.item.status}
									</span>
								</span>
							</div>
							{entry.stale && (
								<span className="hub-status warn">Out of date</span>
							)}
						</div>
						<dl className="space-y-2 text-sm">
							<div className="flex justify-between gap-4">
								<dt className="hub-caption">Source</dt>
								<dd>{entry.provider.name}</dd>
							</div>
							<div className="flex justify-between gap-4">
								<dt className="hub-caption">TMDB</dt>
								<dd>{entry.tmdbId ?? "Not reported"}</dd>
							</div>
							<div className="flex justify-between gap-4">
								<dt className="hub-caption">Checked</dt>
								<dd>
									<time dateTime={entry.checkedAt}>
										{new Date(entry.checkedAt).toLocaleString()}
									</time>
								</dd>
							</div>
						</dl>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="hub-caption">
								Approval and decline require administrator access.
							</p>
							<Button
								type="button"
								variant="secondary"
								className="h-11"
								onClick={() => inspect(entry.item.name, entryFields(entry))}
							>
								Inspect details
							</Button>
						</div>
					</article>
				))
			)}
		</section>
	);
}

/** Sample-mode Now Playing card (isolated demo data only). */
export function NowPlaying({
	inspect,
	open,
}: {
	inspect: Inspect;
	open?: () => void;
}) {
	return (
		<section className="hub-playing">
			<header className="flex items-center justify-between">
				<div>
					<h2 className="hub-heading">Now playing</h2>
					<p className="hub-caption">Sample · Local to this tab</p>
				</div>
				{open && (
					<button
						type="button"
						className="hub-link min-w-11 justify-end"
						onClick={open}
					>
						<span className="md:hidden">Media</span>
						<span className="hidden md:inline">Open media</span>
					</button>
				)}
			</header>
			<div className="hub-list">
				{streams.map((s, i) => {
					const color = i ? "var(--ancharr-purple)" : "var(--ancharr-warning)";
					return (
						<button
							key={s.name}
							type="button"
							className="hub-row"
							onClick={() =>
								inspect(s.name, [
									["Player", s.app],
									["Room", s.room],
									["Quality", s.quality],
									["Progress", `${s.percent}%`],
									["Source", "Sample data"],
								])
							}
						>
							<span className="hub-icon" style={{ color }}>
								<Play aria-hidden />
							</span>
							<span className="min-w-0 grow">
								<strong>{s.name}</strong>
								<span className="hub-caption block wrap-anywhere">
									{s.room}　·　{s.app}
									<span className="@min-[440px]:hidden">　·　{s.quality}</span>
								</span>
							</span>
							<Activity
								className="size-4 shrink-0 @min-[440px]:hidden"
								style={{ color }}
								aria-hidden
							/>
							<span className="hidden w-[46%] items-center gap-4 text-sm text-(--ancharr-secondary) @min-[440px]:flex">
								<Meter percent={s.percent} color={color} />
								{s.percent}%
							</span>
						</button>
					);
				})}
			</div>
		</section>
	);
}

/** What stands in for rows, and which sources cannot vouch for what is shown. */
export function SummaryState({
	model,
	sources,
	empty,
	unknown,
	connect,
	disconnected,
	manage,
}: {
	model: MediaConnectionsModel;
	sources: readonly MediaSourceStatus[];
	/** Nothing in a check that worked; undefined when there are rows. */
	empty?: string;
	unknown: string;
	connect: string;
	disconnected: string;
	manage?: () => void;
}) {
	const online = useOnlineStatus();
	const troubled = sources.filter(({ health }) => health.state !== "ok");
	const read = sources.some(
		({ health }) => health.state === "ok" || health.state === "stale",
	);
	const message = model.failed
		? model.notice || "Saved readings are unavailable."
		: sources.length === 0
			? !online
				? "You are offline and no saved reading is here."
				: model.busy
					? "Loading saved connections…"
					: model.isAdmin
						? connect
						: disconnected
			: read
				? empty
				: unknown;
	const showManage =
		online &&
		model.isAdmin &&
		manage &&
		!model.failed &&
		!model.busy &&
		!sources.length;
	if (!message && (model.failed || !troubled.length)) return null;
	return (
		<div className="space-y-1 py-4 md:py-2">
			{message && (
				<p
					className={
						model.failed ? "text-sm text-(--ancharr-warning)" : "hub-caption"
					}
				>
					{message}
				</p>
			)}
			{!model.failed &&
				troubled.map(({ provider, health }) => (
					<p
						key={provider.id}
						className={
							health.state === "failed"
								? "text-sm text-(--ancharr-warning)"
								: "hub-caption"
						}
					>
						{provider.name}: {health.label}
					</p>
				))}
			{showManage && (
				<button type="button" className="hub-link" onClick={manage}>
					Open Connections
				</button>
			)}
		</div>
	);
}

/** When the shown readings were made: the oldest one, so nothing looks newer than it is. */
export function CheckedLine({
	sources,
}: {
	sources: readonly MediaSourceStatus[];
}) {
	const read = sources.flatMap(({ provider: { reading } }) =>
		reading?.ok ? [reading.checkedAt] : [],
	);
	const oldest = read.sort()[0];
	if (!oldest) return null;
	return (
		<p className="hub-caption">
			{read.length > 1 ? "Oldest check" : "Checked"}{" "}
			<time dateTime={oldest}>{relativeTime(oldest)}</time>
		</p>
	);
}

/** Two apps can report the same film or download, and *arr apps hand over one page of 50. */
function entryCount(
	entries: readonly MediaReadingEntry[],
	[one, many]: readonly [string, string],
): string {
	const perSource = new Map<string, number>();
	for (const { provider } of entries)
		perSource.set(provider.id, (perSource.get(provider.id) ?? 0) + 1);
	const cut = entries.some(
		({ provider }) =>
			["radarr", "sonarr", "lidarr"].includes(provider.driver) &&
			(perSource.get(provider.id) ?? 0) >= 50,
	);
	const count = `${entries.length}${cut ? "+" : ""}`;
	return perSource.size > 1
		? `${count} entries from ${perSource.size} apps`
		: `${count} ${entries.length === 1 ? one : many}`;
}

interface OverviewSummaryProps {
	model: MediaConnectionsModel;
	/** Opens the full page; the queue also passes the entry to select there. */
	open: (entryId?: string) => void;
	manage?: () => void;
	now?: number;
}

const summaryRows = 3;

/** Signed-in Overview card (offline screens 14 & 37): streams from saved readings only. */
export function PlayingSummary({
	model,
	open,
	manage,
	now,
}: OverviewSummaryProps) {
	const { sources, streams: playing } = collectStreams(
		model.failed ? [] : model.providers,
		now,
	);
	return (
		<section className="hub-playing" aria-labelledby="overview-playing">
			<header className="flex items-center justify-between gap-2">
				<div>
					<h2 id="overview-playing" className="hub-heading">
						Now playing
					</h2>
					<CheckedLine sources={sources} />
				</div>
				<button type="button" className="hub-link" onClick={() => open()}>
					{playing.length > summaryRows
						? entryCount(playing, ["stream", "streams"])
						: "Open media"}
				</button>
			</header>
			<div className="hub-list">
				{playing.slice(0, summaryRows).map((entry, index) => {
					const color =
						index % 2 ? "var(--ancharr-purple)" : "var(--ancharr-warning)";
					const { name, detail, status, progress } = entry.item;
					return (
						<button
							key={entry.id}
							type="button"
							className="hub-row"
							onClick={() => open()}
						>
							<span className="hub-icon" style={{ color }}>
								<Play aria-hidden />
							</span>
							<span className="min-w-0 grow">
								<strong className="block wrap-anywhere">{name}</strong>
								<span className="hub-caption block wrap-anywhere">
									{[status, detail, entry.provider.name]
										.filter(Boolean)
										.join(" · ")}
								</span>
							</span>
							{progress !== undefined && (
								<span className="flex shrink-0 items-center gap-4 text-sm text-(--ancharr-secondary) @min-[440px]:w-[40%]">
									<span className="hidden grow @min-[440px]:block">
										<Meter percent={progress} color={color} />
									</span>
									{progress}%
								</span>
							)}
						</button>
					);
				})}
				<SummaryState
					model={model}
					sources={sources}
					manage={manage}
					empty={
						playing.length ? undefined : "Nothing playing in the last check."
					}
					unknown="Playback is unknown until a check succeeds."
					connect="Connect Plex, Jellyfin or Tautulli to see what is playing."
					disconnected="No media server is connected yet."
				/>
			</div>
		</section>
	);
}

/** Signed-in Overview card (offline screens 14 & 37): the queue from saved readings only. */
export function QueueSummary({
	model,
	open,
	manage,
	now,
}: OverviewSummaryProps) {
	const { sources, transfers } = collectDownloads(
		model.failed ? [] : model.providers,
		now,
	);
	return (
		<section className="hub-queue" aria-labelledby="overview-downloads">
			<header className="flex items-center justify-between gap-2">
				<div>
					<h2 id="overview-downloads" className="hub-heading">
						Downloads
					</h2>
					<CheckedLine sources={sources} />
				</div>
				<button type="button" className="hub-link" onClick={() => open()}>
					{transfers.length
						? entryCount(transfers, ["in queue", "in queue"])
						: "Open downloads"}
				</button>
			</header>
			<div className="hub-list">
				{transfers.length > 0 && (
					<div className="queue-line queue-head">
						<span>Title</span>
						<span>Client</span>
						<span>Progress</span>
						<span>Status</span>
						<span>Action</span>
					</div>
				)}
				{transfers.slice(0, summaryRows).map((entry) => {
					const { name, detail, status, progress } = entry.item;
					return (
						<div className="queue-line" key={entry.id}>
							<button
								type="button"
								className="hub-row min-w-0"
								onClick={() => open(entry.id)}
							>
								<span className="hub-icon hidden text-(--ancharr-blue) @min-[860px]:grid">
									<Download aria-hidden />
								</span>
								<span className="min-w-0">
									<strong className="block wrap-anywhere">{name}</strong>
									<span className="hub-caption block wrap-anywhere">
										<span className="@min-[860px]:hidden">
											{entry.provider.name}
											{detail ? " · " : ""}
										</span>
										{detail}
									</span>
								</span>
							</button>
							<span className="hidden truncate @min-[860px]:block">
								{entry.provider.name}
							</span>
							<div className="queue-progress">
								{progress === undefined ? (
									<span className="hub-caption">Not reported</span>
								) : (
									<>
										<Meter
											percent={progress}
											color={transferMeterColor(entry)}
										/>
										<span>{progress}%</span>
									</>
								)}
							</div>
							<span
								className={
									entry.transferState === "warning"
										? "queue-status text-(--ancharr-warning)"
										: "queue-status"
								}
							>
								{status}
							</span>
							<button
								type="button"
								onClick={() => open(entry.id)}
								className="hub-link @min-[280px]:@max-[860px]:justify-self-end"
								aria-label={`View queue for ${name}`}
							>
								View queue
							</button>
						</div>
					);
				})}
				<SummaryState
					model={model}
					sources={sources}
					manage={manage}
					empty={
						transfers.length ? undefined : "No downloads in the last check."
					}
					unknown="The queue is unknown until a check succeeds."
					connect="Connect a download app to see its queue."
					disconnected="No download app is connected yet."
				/>
			</div>
		</section>
	);
}

/** Sample-mode Download Queue card (isolated demo data only; pause/resume stays local to this tab). */
export function Queue({
	paused,
	toggle,
	open,
	review,
	approved,
	inspect,
}: {
	paused: string[];
	toggle: (item: string) => void;
	open?: () => void;
	review?: () => void;
	approved: boolean;
	inspect: Inspect;
}) {
	const [changed, setChanged] = useState<string>();
	const compact = useMediaQuery(COMPACT_QUEUE);
	const rows = approved
		? [
				...sampleDownloads,
				{
					name: "North Shore",
					app: "SABnzbd",
					manager: "Sonarr",
					percent: 0,
					minutes: 0,
				},
			]
		: sampleDownloads;
	const jobs = rows.map((job, i) => {
		const stopped = paused.includes(job.name);
		return {
			...job,
			i,
			stopped,
			color: stopped
				? "var(--ancharr-warning)"
				: i % 2
					? "var(--primary)"
					: "var(--ancharr-blue)",
			remaining: stopped
				? "Paused"
				: job.percent
					? `${job.minutes} min`
					: "Queued",
		};
	});
	type Job = (typeof jobs)[number];
	const queue = useQueueSearch(
		jobs.map((job) => ({
			id: job.name,
			name: job.name,
			source: `${job.app} ${job.manager}`,
			status: job.remaining,
			state: job.stopped ? "paused" : job.percent ? "active" : "queued",
		})),
	);
	const shownJobs = jobs.filter(({ name }) => queue.shown(name));
	const details = (job: Job) =>
		inspect(job.name, [
			["Client", job.app],
			["Manager", job.manager],
			["Progress", `${job.percent}%`],
			["Remaining", job.remaining],
			["Source", "Sample data"],
		]);
	/** View queue on the overview, Pause or Resume on the queue's own page. */
	const actionFor = (job: Job) =>
		open ? (
			<button type="button" onClick={open} className="hub-link">
				View queue
			</button>
		) : (
			<Button
				variant="secondary"
				className="min-h-11 min-w-11"
				onClick={() => {
					toggle(job.name);
					setChanged(job.name);
				}}
				aria-label={`${job.stopped ? "Resume" : "Pause"} ${job.name}`}
			>
				{job.stopped ? <Play aria-hidden /> : <Pause aria-hidden />}
				<span className="hidden sm:inline">
					{job.stopped ? "Resume" : "Pause"}
				</span>
			</Button>
		);
	return (
		<section className="hub-queue">
			<header className="flex items-center justify-between gap-2">
				<div>
					<h2 className="hub-heading">
						{open ? "Downloads" : "Transfer queue"}
					</h2>
					<p className="hub-caption">Sample · Local to this tab</p>
				</div>
				{open && (
					<button type="button" className="hub-link md:hidden" onClick={open}>
						{rows.length} in queue
					</button>
				)}
				<span className="hub-caption hidden md:block">
					{rows.length} {rows.length === 1 ? "item" : "items"}
				</span>
			</header>
			{queue.controls}
			{compact ? (
				<QueueCards
					aria-label="Transfers"
					cards={shownJobs.map((job) => ({
						id: job.name,
						name: job.name,
						source: `${job.app}　·　${job.manager}`,
						progress: job.percent,
						color: job.color,
						status:
							!job.stopped && job.percent > 0
								? `${job.remaining} left`
								: job.remaining,
						warn: job.stopped,
						open: () => details(job),
						action: actionFor(job),
					}))}
				/>
			) : (
				<table className="hub-list" aria-label="Transfers">
					<thead className="contents">
						<tr className="queue-line queue-head">
							<th scope="col">Title</th>
							<th scope="col">Client</th>
							<th scope="col">Progress</th>
							<th scope="col">Time left</th>
							<th scope="col">Action</th>
						</tr>
					</thead>
					<tbody className="contents">
						{shownJobs.map((job) => {
							const { i, stopped, color, remaining } = job;
							return (
								<tr className="queue-line" key={job.name}>
									<td className="contents">
										<button
											type="button"
											className="hub-row"
											onClick={() => details(job)}
										>
											<span
												className="hub-icon hidden @min-[860px]:grid"
												style={{
													color: i ? "var(--ancharr-blue)" : "var(--primary)",
												}}
											>
												<Download aria-hidden />
											</span>
											<span>
												<strong>{job.name}</strong>
												<span className="hub-caption block @min-[860px]:hidden">
													{job.app}　·　{job.manager}
												</span>
											</span>
										</button>
									</td>
									<td className="hidden @min-[860px]:block">{job.app}</td>
									<td className="queue-progress">
										<Meter percent={job.percent} color={color} />
										<span>{job.percent}%</span>
									</td>
									<td
										className={
											stopped
												? "queue-status text-(--ancharr-warning)"
												: "queue-status"
										}
									>
										{remaining}
										{!stopped && job.percent > 0 && (
											<span className="@min-[860px]:hidden"> left</span>
										)}
									</td>
									<td className="contents">{actionFor(job)}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
			{queue.none}
			<output className="sr-only">
				{changed &&
					`${changed} ${paused.includes(changed) ? "paused" : "resumed"}`}
			</output>
			{review && (
				<button
					type="button"
					className="hub-link mx-auto mt-3 md:hidden"
					onClick={review}
				>
					Review requests
				</button>
			)}
		</section>
	);
}

/** Sample-mode Request Review card (isolated demo data; never contacts Overseerr). */
export function RequestReview({
	approved,
	approve,
	open,
	openMedia,
}: {
	approved: boolean;
	approve: () => void;
	open: () => void;
	openMedia?: () => void;
}) {
	const [declined, setDeclined] = useState(false);

	if (approved || declined) {
		return (
			<section className="media-review-grid">
				<div className="space-y-3">
					<span
						className={
							approved
								? "hub-icon text-primary"
								: "hub-icon text-(--ancharr-warning)"
						}
					>
						{approved ? <Check aria-hidden /> : <X aria-hidden />}
					</span>
					<h2 className="hub-heading">
						{approved ? "Request approved" : "Request declined"}
					</h2>
					<p className="text-sm text-(--ancharr-secondary)">
						{approved
							? "Added to the sample queue. No real Overseerr or *arr service was contacted."
							: "Declined in this sample tab only. No real provider was contacted."}
					</p>
					<p className="hub-caption">
						North Shore · Series · Season 1 · Sample
					</p>
				</div>
				<div className="hub-card space-y-4">
					<ol className="space-y-3">
						<li className="flex items-center gap-3">
							<Check aria-hidden className="size-4 text-primary" />
							<span>
								<strong className="block">
									{approved ? "Approved in sample" : "Declined in sample"}
								</strong>
								<span className="hub-caption">Local demo state only</span>
							</span>
						</li>
						{approved && (
							<li className="flex items-center gap-3">
								<Download
									aria-hidden
									className="size-4 text-(--ancharr-blue)"
								/>
								<span>
									<strong className="block">Added to sample queue</strong>
									<span className="hub-caption">Sonarr · SABnzbd (sample)</span>
								</span>
							</li>
						)}
					</ol>
					<Button className="h-11 w-full" onClick={open}>
						View downloads
					</Button>
					{openMedia && (
						<Button variant="ghost" className="h-11 w-full" onClick={openMedia}>
							Back to media
						</Button>
					)}
				</div>
			</section>
		);
	}

	return (
		<section className="media-review-grid">
			<div className="space-y-3">
				<div className="flex flex-wrap items-center gap-2">
					<span className="hub-icon text-(--ancharr-warning)">
						<Clapperboard aria-hidden />
					</span>
					<span className="hub-status warn">Sample</span>
				</div>
				<h2 className="hub-heading">North Shore</h2>
				<p className="text-sm text-(--ancharr-secondary)">
					Approve this example request to add the season to the sample queue. No
					real provider is contacted.
				</p>
			</div>
			<div className="hub-card space-y-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<strong>Series · Season 1 · HD 1080p</strong>
					<span className="hub-status">Awaiting review</span>
				</div>
				<dl className="divide-y text-sm">
					{[
						["Category", "Series"],
						["Quality", "HD 1080p"],
						["Manager", "Sonarr (sample)"],
						["Source", "Sample demo"],
					].map(([term, value]) => (
						<div key={term} className="flex justify-between gap-4 py-2.5">
							<dt className="hub-caption">{term}</dt>
							<dd>{value}</dd>
						</div>
					))}
				</dl>
				<div className="grid gap-2 @min-[560px]:grid-cols-2">
					<Button className="h-11" onClick={approve}>
						<Check aria-hidden /> Approve request
					</Button>
					<Button
						variant="secondary"
						className="h-11"
						onClick={() => setDeclined(true)}
					>
						<X aria-hidden /> Decline
					</Button>
					{openMedia && (
						<Button variant="ghost" className="h-11 w-full" onClick={openMedia}>
							Decide later
						</Button>
					)}
				</div>
			</div>
		</section>
	);
}
