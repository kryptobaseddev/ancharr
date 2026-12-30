import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	Bell,
	Box,
	ChevronRight,
	Download,
	Globe,
	HardDrive,
	House,
	Layers,
	Lock,
	type LucideIcon,
	Network,
	Play,
	Search,
} from "lucide-react";
import { lazy, Suspense, useState, useSyncExternalStore } from "react";
import {
	type Driver,
	drivers,
	isHomeEntity,
	type Provider,
	type Reading,
	type ReadingItem,
	type ScheduleInterval,
	scheduleLabels,
} from "#/lib/adapters/providers";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { saysTrouble } from "#/lib/routines/catalog";
import { connectionHealth } from "./connection-health";
import { type Inspect, Meter } from "./hub-panels";

const NasReadings = lazy(() =>
	import("./nas-readings").then((module) => ({ default: module.NasReadings })),
);

const endpoint = "/api/providers";

export const providersQueryRoot = ["providers"] as const;
export const providersQueryKey = (userId: string) =>
	[...providersQueryRoot, userId] as const;

export type ApprovedRange = {
	cidr: string;
	kind: "lan" | "tailscale";
	confirmedAt: string;
	/** A user id: shown only as "you" or somebody else. */
	approvedBy: string;
};
export type ContactException = {
	cidr: string;
	addedAt: string;
	addedBy: string;
};
/** The networks the owner approved, and those Ancharr must never contact. */
export type RangeLists = {
	approvedRanges: ApprovedRange[];
	exceptions: ContactException[];
};

/** The range lists are there for admins only. */
type Catalog = Partial<RangeLists> & {
	providers: Provider[];
	canSave: boolean;
	signInOrigin?: string;
};
type SaveCommand = Pick<Provider, "driver" | "name" | "baseUrl"> & {
	action: "save";
	id?: string;
	identity?: string;
	token?: string;
	homeStates?: boolean;
	homeRooms?: boolean;
	homeNetwork?: boolean;
};
type ProviderCommand =
	| SaveCommand
	| { action: "poll" | "delete"; id: string }
	| {
			action: "schedule";
			id: string;
			intervalMinutes: ScheduleInterval | null;
	  };

/** The saved catalog, shared with whatever else shows part of it. */
export const catalogQuery = (userId: string) =>
	queryOptions({
		queryKey: providersQueryKey(userId),
		queryFn: ({ signal }) =>
			sessionRequest<Catalog>(endpoint, undefined, signal),
		retry: false,
		staleTime: 60_000,
	});

/** Saved readings are re-read from the hub while the tab is visible and a schedule exists. */
const SCHEDULED_REFETCH_MS = 120_000;
type Model = ReturnType<typeof useConnections>;

export const networkDrivers: Driver[] = [
	"technitium",
	"pihole",
	"adguard",
	"npm",
	"caddy",
	"traefik",
	"tailscale",
	"unifi",
	"opnsense",
];
export const nasDrivers: Driver[] = ["synology", "ugreen"];

/**
 * Session-scoped provider cache via TanStack Query.
 * Only reads saved DB state on load; never contacts providers unless an admin triggers Check.
 */
export function useConnections({
	userId,
	sample,
	isAdmin,
	onUnauthorized,
}: {
	userId?: string;
	sample: boolean;
	isAdmin: boolean;
	onUnauthorized: () => void;
}) {
	const queryClient = useQueryClient();
	const [mutating, setMutating] = useState(false);
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();
	const active = Boolean(userId && !sample);
	const key = userId
		? providersQueryKey(userId)
		: ([...providersQueryRoot, "signed-out"] as const);

	const query = useQuery<Catalog, unknown>({
		queryKey: key,
		enabled: active,
		retry: false,
		staleTime: 60_000,
		refetchOnWindowFocus: false,
		// Reads saved DB state only; never contacts providers. Paused in background tabs.
		refetchInterval: (current) =>
			current.state.data?.providers.some((item) => item.schedule)
				? SCHEDULED_REFETCH_MS
				: false,
		refetchIntervalInBackground: false,
		queryFn: async () => {
			try {
				return await sessionRequest<Catalog>(endpoint);
			} catch (error) {
				if (error instanceof Response && error.status === 401) {
					queryClient.removeQueries({ queryKey: providersQueryRoot });
					onUnauthorized();
				}
				throw error;
			}
		},
	});

	async function load() {
		if (!active || !online) return;
		setNotice("");
		await query.refetch();
	}

	async function change(command: ProviderCommand): Promise<boolean> {
		if (!active || !isAdmin || mutating || !online) return false;
		setMutating(true);
		setNotice("");
		try {
			if (command.action === "delete") {
				await sessionRequest<{ ok: true; id: string }>(endpoint, command);
				queryClient.setQueryData<Catalog>(key, (current) =>
					current
						? {
								...current,
								providers: current.providers.filter(
									(item) => item.id !== command.id,
								),
							}
						: current,
				);
				setNotice("Removed the connection from Ancharr.");
			} else if (command.action === "poll") {
				const { provider, reading } = await sessionRequest<{
					provider: Provider;
					reading: Reading;
				}>(endpoint, command);
				queryClient.setQueryData<Catalog>(key, (current) =>
					current
						? {
								...current,
								providers: current.providers.map((item) =>
									item.id === command.id ? { ...provider, reading } : item,
								),
							}
						: current,
				);
				setNotice(
					reading.ok
						? "Check complete."
						: "Connection failed. Verify the address and credentials.",
				);
			} else if (command.action === "schedule") {
				const { provider } = await sessionRequest<{ provider: Provider }>(
					endpoint,
					command,
				);
				queryClient.setQueryData<Catalog>(key, (current) =>
					current
						? {
								...current,
								providers: current.providers.map((item) =>
									item.id === provider.id ? provider : item,
								),
							}
						: current,
				);
				setNotice(
					command.intervalMinutes === null
						? "Automatic checks are off."
						: `Automatic checks: ${scheduleLabels[command.intervalMinutes].toLowerCase()}.`,
				);
			} else {
				const { provider } = await sessionRequest<{ provider: Provider }>(
					endpoint,
					command,
				);
				queryClient.setQueryData<Catalog>(key, (current) =>
					current
						? {
								...current,
								providers: [
									provider,
									...current.providers.filter(
										(item) => item.id !== provider.id,
									),
								],
							}
						: current,
				);
				setNotice(
					provider.schedule
						? `Connection saved. Automatic checks: ${scheduleLabels[provider.schedule.intervalMinutes].toLowerCase()}. Select Check to read it now.`
						: "Connection saved. Select Check to read the service.",
				);
			}
			return true;
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				queryClient.removeQueries({ queryKey: providersQueryRoot });
				onUnauthorized();
				return false;
			}
			if (error instanceof Response && error.status === 409) {
				setNotice(
					command.action === "poll"
						? "A check is already running or the connection changed. Try again."
						: "Configure ANCHARR_MASTER_KEY on the server before saving credentials.",
				);
				return false;
			}
			setNotice(
				command.action === "save"
					? "Could not save. Check the private address and credentials."
					: "Could not confirm the change. Reload connections and try again.",
			);
			return false;
		} finally {
			setMutating(false);
		}
	}

	return {
		userId,
		sample: !active,
		isAdmin,
		providers: active ? (query.data?.providers ?? []) : [],
		canSave: active && isAdmin ? query.data?.canSave : false,
		signInOrigin: active && isAdmin ? query.data?.signInOrigin : undefined,
		busy: mutating || (active && (query.isFetching || !online)),
		failed: active && query.isError,
		notice:
			notice ||
			(active && query.isError
				? "Could not load connections. Check the server and try again."
				: ""),
		change,
		load,
	};
}

const driverIcons: Record<Driver, LucideIcon> = {
	technitium: Globe,
	pihole: Globe,
	adguard: Globe,
	npm: Lock,
	caddy: Lock,
	traefik: Lock,
	docker: Box,
	tailscale: Network,
	radarr: Layers,
	sonarr: Layers,
	lidarr: Layers,
	bazarr: Layers,
	prowlarr: Search,
	overseerr: Bell,
	plex: Play,
	tautulli: Activity,
	jellyfin: Play,
	"home-assistant": House,
	sabnzbd: Download,
	nzbget: Download,
	qbittorrent: Download,
	synology: HardDrive,
	ugreen: HardDrive,
	beszel: Activity,
	unifi: Network,
	opnsense: Network,
};

export function DriverIcon({ driver }: { driver: Driver }) {
	const Icon = driverIcons[driver];
	return (
		<span className="hub-icon bg-accent text-primary">
			<Icon aria-hidden />
		</span>
	);
}

/**
 * Read-only view of the providers summary already cached by the active session's
 * useConnections observer. Never starts its own fetch.
 */
export function useCachedProviders(): Provider[] | undefined {
	const cache = useQueryClient().getQueryCache();
	const catalog = useSyncExternalStore(
		(notify) => cache.subscribe(notify),
		() =>
			cache
				.findAll({ queryKey: providersQueryRoot })
				.find((entry) => entry.getObserversCount() > 0 && entry.state.data)
				?.state.data as Catalog | undefined,
		() => undefined,
	);
	return catalog?.providers;
}

export function Health({ provider }: { provider: Provider }) {
	const health = connectionHealth(provider);
	const reading = provider.reading;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<span
				className={health.state === "ok" ? "hub-status" : "hub-status warn"}
				data-state={health.state}
			>
				{health.label}
			</span>
			{reading && (
				<time className="hub-caption" dateTime={reading.checkedAt}>
					Checked {new Date(reading.checkedAt).toLocaleString()}
					{reading.trigger === "scheduled" && " · automatic"}
				</time>
			)}
			{health.state === "failed" && (
				<span className="hub-caption">
					{health.lastOkAt ? (
						<>
							Last worked{" "}
							<time dateTime={health.lastOkAt}>
								{new Date(health.lastOkAt).toLocaleString()}
							</time>
						</>
					) : (
						"Has not worked yet"
					)}
				</span>
			)}
			{reading?.ok &&
				reading.backups?.slice(0, 5).map((backup, _, { length }) => (
					<span key={backup.name} className="hub-caption">
						{length > 1 ? `Last backup, ${backup.name}: ` : "Last backup: "}
						{backup.lastSuccessAt ? (
							<time dateTime={backup.lastSuccessAt}>
								{new Date(backup.lastSuccessAt).toLocaleString()}
							</time>
						) : (
							"not known"
						)}
					</span>
				))}
		</div>
	);
}

type ReadingView = {
	title: string;
	kinds: readonly ReadingItem["kind"][];
	drivers: readonly Driver[];
};

const views = {
	overview: {
		title: "Provider activity",
		// Streams and transfers have their own cards on Overview.
		kinds: ["request", "drive"],
		drivers,
	},
	devices: {
		title: "Storage and nodes",
		kinds: ["drive", "device"],
		drivers: ["tailscale", "beszel", ...nasDrivers],
	},
	network: {
		title: "DNS and mesh readings",
		// Proxy routes have their own table on Network.
		kinds: ["dns", "device"],
		drivers: ["technitium", "pihole", "adguard", "tailscale"],
	},
	containers: {
		title: "Container status",
		kinds: ["container"],
		drivers: ["docker"],
	},
	services: {
		title: "Service checks",
		kinds: ["service", "room", "scene"],
		drivers,
	},
	media: {
		title: "Media activity",
		kinds: ["stream", "library", "upcoming", "missing"],
		drivers: ["plex", "tautulli", "jellyfin", "radarr", "sonarr", "lidarr"],
	},
	downloads: {
		title: "Download queue",
		kinds: ["transfer"],
		drivers: ["sabnzbd", "nzbget", "qbittorrent", "radarr", "sonarr", "lidarr"],
	},
	requests: {
		title: "Media requests",
		kinds: ["request"],
		drivers: ["overseerr"],
	},
} satisfies Record<string, ReadingView>;

/** Read-only confirmed provider readings with explicit check freshness timestamps. */
export function ProviderReadings({
	view,
	model,
	manage,
	inspect,
}: {
	view: keyof typeof views;
	model: Model;
	manage?: () => void;
	inspect: Inspect;
}) {
	if (model.sample) return null;
	const { title, kinds, drivers: eligible }: ReadingView = views[view];
	const sources = model.failed
		? []
		: model.providers.filter(
				(item) =>
					eligible.includes(item.driver) ||
					// Its computers are listed on Devices, not among DNS and mesh names.
					(!(view === "network" && item.driver === "beszel") &&
						item.reading?.items.some((entry) => kinds.includes(entry.kind))),
			);
	// Devices shows NAS exports in their own storage detail, so their items skip the generic rows.
	const nas =
		view === "devices"
			? sources.filter(
					(item) => nasDrivers.includes(item.driver) && item.reading?.ok,
				)
			: [];
	const entries = sources
		.filter((provider) => !nas.includes(provider))
		.flatMap((provider) =>
			provider.reading?.ok
				? provider.reading.items
						// Named lamps and switches have their own page, Smart home.
						.filter(
							(item) =>
								(kinds.includes(item.kind) ||
									(view === "devices" &&
										provider.driver === "beszel" &&
										item.labels?.truncated === "true")) &&
								!isHomeEntity(item),
						)
						.map((item) => ({ item, provider }))
				: [],
		);
	const failed = sources.filter((item) => item.reading && !item.reading.ok);
	const pending = sources.filter((item) => !item.reading);
	const stale = sources.filter(
		(item) => connectionHealth(item).state === "stale",
	);
	if (view === "overview" && !sources.length && !model.failed) return null;

	return (
		<section className="hub-card space-y-3">
			<header className="flex items-center justify-between gap-2">
				<h2 className="hub-heading">{title}</h2>
				{model.isAdmin && manage && (
					<button type="button" className="hub-link" onClick={manage}>
						Connections
					</button>
				)}
			</header>
			{model.failed ? (
				<p className="hub-caption">{model.notice}</p>
			) : (
				<>
					{failed.length > 0 && (
						<p className="text-sm text-(--ancharr-warning)">
							Last check failed · {failed.map((item) => item.name).join(", ")}
						</p>
					)}
					{stale.length > 0 && (
						<p className="text-sm text-(--ancharr-warning)">
							Not current · {stale.map((item) => item.name).join(", ")}
						</p>
					)}
					{pending.length > 0 && (
						<p className="hub-caption">
							Not checked yet · {pending.map((item) => item.name).join(", ")}
						</p>
					)}
					{failed.length + stale.length + pending.length > 0 && (
						<p className="hub-caption">
							{model.isAdmin
								? "Open Connections to see why and check again."
								: "Ask an administrator to check these connections."}
						</p>
					)}
					{!entries.length &&
						!nas.length &&
						!pending.length &&
						!failed.length && (
							<p className="hub-caption">
								{model.busy
									? "Loading connections…"
									: !sources.length
										? model.isAdmin
											? "Pair a source in Connections and select Check to see confirmed readings."
											: "No paired sources configured yet."
										: "No matching items in the latest confirmed checks."}
							</p>
						)}
					<div className="divide-y empty:hidden">
						{(view === "overview" ? entries.slice(0, 5) : entries).map(
							({ item, provider }) => (
								<button
									key={`${provider.id}:${item.kind}:${item.id}`}
									type="button"
									className="hub-row w-full py-3"
									data-urgent={
										(item.kind === "drive" && saysTrouble(item.status)) ||
										undefined
									}
									onClick={() =>
										inspect(item.name, [
											["Source", provider.name],
											["Type", item.kind],
											["Status", item.status],
											["Details", item.detail],
											["Reading", connectionHealth(provider).label],
											[
												"Progress",
												item.progress === undefined
													? undefined
													: `${item.progress}%`,
											],
											[
												"Checked",
												provider.reading &&
													new Date(provider.reading.checkedAt).toLocaleString(),
											],
											// Speeds have their own card, with units.
											...Object.entries(item.labels ?? {}).filter(
												([key]) => !key.startsWith("network"),
											),
										])
									}
								>
									<DriverIcon driver={provider.driver} />
									<span className="min-w-0 grow">
										<strong className="block">{item.name}</strong>
										<span className="hub-caption block">
											{provider.name} · {item.status}
											{item.detail ? ` · ${item.detail}` : ""}
										</span>
										{item.progress !== undefined && (
											<span className="mt-2 flex items-center gap-3 text-sm">
												<Meter
													percent={Math.min(100, Math.max(0, item.progress))}
													color="var(--ancharr-blue)"
												/>
												{item.progress}%
											</span>
										)}
										{provider.reading && (
											<time
												className="mt-1 block text-xs text-muted-foreground"
												dateTime={provider.reading.checkedAt}
											>
												Checked{" "}
												{new Date(provider.reading.checkedAt).toLocaleString()}
											</time>
										)}
									</span>
									<ChevronRight
										className="size-4 shrink-0 text-muted-foreground"
										aria-hidden
									/>
								</button>
							),
						)}
					</div>
					{nas.length > 0 && (
						<Suspense
							fallback={
								<p className="hub-caption" aria-busy="true" aria-live="polite">
									Loading storage details…
								</p>
							}
						>
							<NasReadings sources={nas} inspect={inspect} />
						</Suspense>
					)}
					{!entries.length &&
						sources
							.filter((item) => item.reading?.ok && !nas.includes(item))
							.map((item) => (
								<div
									key={item.id}
									className="flex flex-wrap items-center justify-between gap-2 text-sm"
								>
									<span>{item.name}</span>
									<Health provider={item} />
								</div>
							))}
				</>
			)}
		</section>
	);
}
