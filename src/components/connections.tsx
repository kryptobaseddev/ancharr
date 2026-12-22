import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Box,
	ChevronRight,
	Globe,
	HardDrive,
	Lock,
	Network,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
} from "lucide-react";
import { type FormEvent, useState, useSyncExternalStore } from "react";
import {
	type Driver,
	driverLabels,
	drivers,
	type Provider,
	type Reading,
	type ReadingItem,
	type ScheduleInterval,
	scheduleIntervals,
	scheduleLabels,
} from "#/lib/adapters/providers";
import { sessionRequest } from "#/lib/owner-request";
import {
	connectionHealth,
	isLoopbackHttpOrigin,
	pairingPreflight,
	signInAccess,
} from "./connection-health";
import { type Inspect, Meter } from "./hub-panels";
import { NasReadings } from "./nas-readings";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const endpoint = "/api/providers";

export const providersQueryRoot = ["providers"] as const;
export const providersQueryKey = (userId: string) =>
	[...providersQueryRoot, userId] as const;

type Catalog = {
	providers: Provider[];
	canSave: boolean;
	signInOrigin?: string;
};
type SaveCommand = Pick<Provider, "driver" | "name" | "baseUrl"> & {
	action: "save";
	id?: string;
	identity?: string;
	token?: string;
};
type ProviderCommand =
	| SaveCommand
	| { action: "poll" | "delete"; id: string }
	| {
			action: "schedule";
			id: string;
			intervalMinutes: ScheduleInterval | null;
	  };

/** Saved readings are re-read from the hub while the tab is visible and a schedule exists. */
const SCHEDULED_REFETCH_MS = 120_000;
type Model = ReturnType<typeof useConnections>;

const capabilities: Record<Driver, string> = {
	technitium: "DNS zones",
	pihole: "Local DNS",
	npm: "Proxy hosts",
	caddy: "Private routes",
	docker: "Container state via a scoped connector",
	tailscale:
		"Enrolled nodes · tag:nas only in the separate server-opt-in admin flow",
	radarr: "Movie queue, missing and upcoming",
	sonarr: "Series queue, missing and upcoming",
	lidarr: "Music queue, missing and upcoming",
	bazarr: "Subtitle service",
	prowlarr: "Indexer service",
	overseerr: "Media requests",
	plex: "Playback sessions",
	tautulli: "Plex activity",
	"home-assistant": "Rooms and scenes",
	sabnzbd: "Download queue",
	nzbget: "Download queue",
	synology: "Drive and storage pool health from your local export",
	ugreen: "Volume usage from your local export",
};

const networkDrivers: Driver[] = [
	"technitium",
	"pihole",
	"npm",
	"caddy",
	"tailscale",
];
const nasDrivers: Driver[] = ["synology", "ugreen"];
const homeDrivers: Driver[] = ["docker", "home-assistant", ...nasDrivers];
const groups = [
	{ title: "Network", items: networkDrivers },
	{ title: "Home and compute", items: homeDrivers },
	{
		title: "Media",
		items: drivers.filter(
			(driver) =>
				!networkDrivers.includes(driver) && !homeDrivers.includes(driver),
		),
	},
];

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
		if (!active) return;
		setNotice("");
		await query.refetch();
	}

	async function change(command: ProviderCommand): Promise<boolean> {
		if (!active || !isAdmin || mutating) return false;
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
				setNotice("Connection saved. Select Check to read the service.");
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
		sample: !active,
		isAdmin,
		providers: active ? (query.data?.providers ?? []) : [],
		canSave: active && isAdmin ? query.data?.canSave : false,
		signInOrigin: active && isAdmin ? query.data?.signInOrigin : undefined,
		busy: mutating || (active && query.isFetching),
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

function DriverIcon({ driver }: { driver: Driver }) {
	const Icon =
		driver === "docker"
			? Box
			: driver === "npm" || driver === "caddy"
				? Lock
				: driver === "tailscale"
					? Network
					: networkDrivers.includes(driver)
						? Globe
						: HardDrive;
	return (
		<span className="hub-icon bg-accent text-primary">
			<Icon aria-hidden />
		</span>
	);
}

function PairForm({
	driver,
	provider,
	model,
	close,
}: {
	driver: Driver;
	provider?: Provider;
	model: Model;
	close: () => void;
}) {
	const fixedOrigin = driver === "tailscale";
	const [origin, setOrigin] = useState(
		provider?.baseUrl ?? (fixedOrigin ? "https://api.tailscale.com" : ""),
	);
	const identity = driver === "npm" || driver === "nzbget";
	const nasExport = nasDrivers.includes(driver);
	const optionalToken = driver === "docker" || nasExport;
	const credential =
		identity || driver === "pihole"
			? "Password"
			: nasExport
				? "Export bearer token"
				: "API token";
	const keep = Boolean(provider && provider.baseUrl === origin);

	async function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const form = event.currentTarget;
		const data = new FormData(form);
		const name = String(data.get("name") || "").trim();
		const token = String(data.get("credential") || "");
		const user = String(data.get("identity") || "").trim();
		// Clear credential inputs immediately so secrets never linger in DOM state.
		const credInput = form.querySelector<HTMLInputElement>(
			'[name="credential"]',
		);
		if (credInput) credInput.value = "";
		const idInput = form.querySelector<HTMLInputElement>('[name="identity"]');
		if (idInput) idInput.value = "";

		const saved = await model.change({
			action: "save",
			driver,
			id: provider?.id,
			name,
			baseUrl: origin,
			...(user && { identity: user }),
			...(token && { token }),
		});
		if (saved) close();
	}

	return (
		<form
			className="hub-card max-w-xl space-y-4"
			autoComplete="off"
			onSubmit={(event) => void handleSubmit(event)}
		>
			<div className="hub-row">
				<DriverIcon driver={driver} />
				<span>
					<strong className="block">{driverLabels[driver]}</strong>
					<span className="hub-caption">{capabilities[driver]}</span>
				</span>
			</div>
			<fieldset className="space-y-3" disabled={model.busy}>
				<Label htmlFor="connection-name">Name</Label>
				<Input
					id="connection-name"
					name="name"
					autoComplete="off"
					required
					maxLength={80}
					className="h-11"
					defaultValue={provider?.name ?? driverLabels[driver]}
				/>
				<Label htmlFor="connection-origin">Server address</Label>
				<Input
					id="connection-origin"
					type="url"
					autoComplete="url"
					aria-describedby="connection-origin-hint"
					className="h-11"
					placeholder="https://192.168.1.20:8443"
					required
					readOnly={fixedOrigin}
					value={origin}
					onChange={(event) => setOrigin(event.target.value.trim())}
				/>
				<p id="connection-origin-hint" className="hub-caption">
					{fixedOrigin
						? "Uses https://api.tailscale.com to read enrolled nodes only when you select Check. Saving or checking never changes tags; tag:nas requires server opt-in and the separate admin approval flow."
						: driver === "docker"
							? "Use a separately configured, private read-only socket proxy on a private port. Direct Docker daemon ports are blocked."
							: nasExport
								? "Address of your own local export on a private address. Ancharr only reads /ancharr-nas-export.json there and never signs in to the NAS."
								: "Use a private RFC 1918 IPv4 address with protocol and port only. Use HTTPS for credentials."}
				</p>
				{driver !== "caddy" && (
					<div className="space-y-3" key={origin}>
						{identity && (
							<>
								<Label htmlFor="connection-user">
									{driver === "npm" ? "Email" : "Username"}
								</Label>
								<Input
									id="connection-user"
									name="identity"
									type={driver === "npm" ? "email" : "text"}
									required={!keep}
									autoComplete="off"
									className="h-11"
								/>
							</>
						)}
						<Label htmlFor="connection-token">
							{optionalToken ? `${credential} (optional)` : credential}
						</Label>
						<Input
							id="connection-token"
							name="credential"
							type="password"
							autoComplete="new-password"
							required={!keep && !optionalToken}
							className="h-11"
						/>
						{pairingPreflight[driver] && (
							<ul
								className="hub-caption list-disc space-y-1 pl-5"
								aria-label={`Before pairing ${driverLabels[driver]}`}
							>
								{pairingPreflight[driver]?.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						)}
						<p className="hub-caption">
							{keep
								? "Leave credentials blank to keep the saved values for this address."
								: optionalToken
									? "Leave blank if your private read-only connector or export does not use a bearer token."
									: "Credentials are encrypted on the server. Use a read-only account."}
						</p>
					</div>
				)}
				<div className="flex flex-wrap justify-end gap-2 pt-2">
					<Button
						className="h-11"
						type="button"
						variant="ghost"
						onClick={close}
					>
						Cancel
					</Button>
					<Button className="h-11" type="submit">
						Save connection
					</Button>
				</div>
			</fieldset>
		</form>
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

function ScheduleControl({
	provider,
	model,
}: {
	provider: Provider;
	model: Model;
}) {
	const id = `schedule-${provider.id}`;
	const schedule = provider.schedule;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Label htmlFor={id} className="hub-caption">
				Automatic check
			</Label>
			<select
				id={id}
				className="h-11 rounded-md border bg-background px-3 text-sm"
				disabled={model.busy}
				aria-describedby={model.busy ? "connections-status" : undefined}
				value={schedule ? String(schedule.intervalMinutes) : "off"}
				onChange={(event) => {
					const value = event.target.value;
					void model.change({
						action: "schedule",
						id: provider.id,
						intervalMinutes:
							value === "off" ? null : (Number(value) as ScheduleInterval),
					});
				}}
			>
				<option value="off">Off</option>
				{scheduleIntervals.map((minutes) => (
					<option key={minutes} value={minutes}>
						{scheduleLabels[minutes]}
					</option>
				))}
			</select>
			{schedule && (
				<span className="hub-caption">
					Next{" "}
					<time dateTime={schedule.nextAt}>
						{new Date(schedule.nextAt).toLocaleString()}
					</time>
					{schedule.failures > 0 && " · retrying less often after failures"}
				</span>
			)}
		</div>
	);
}

function Health({ provider }: { provider: Provider }) {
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
		</div>
	);
}

/** Which address to sign in at, from the hub's own configuration. Admin only. */
export function SignInAddress({
	configured,
	current,
}: {
	configured: string;
	current: string;
}) {
	const access = signInAccess(configured, current);
	return (
		<section className="hub-card space-y-2" aria-labelledby="sign-in-address">
			<h2 id="sign-in-address" className="hub-heading">
				Sign-in address
			</h2>
			<p className="text-sm">
				Sign in and bookmark{" "}
				<strong className="wrap-anywhere">{configured}</strong>
			</p>
			{access === "secure" ? (
				<p className="hub-caption">You are on the secure sign-in address.</p>
			) : access === "local-http" ? (
				<p className="hub-caption" role="note">
					{isLoopbackHttpOrigin(configured)
						? "You are on the configured local HTTP loopback address. This connection is not HTTPS; configure an HTTPS sign-in address before signing in from other devices."
						: "You are on the configured plain HTTP address. This connection is not HTTPS; configure an HTTPS sign-in address for passkeys and encrypted sign-in."}
				</p>
			) : access === "http" ? (
				<p className="hub-caption" role="note">
					This page was opened over plain HTTP at{" "}
					<span className="wrap-anywhere">{current}</span>. A local HTTP
					shortcut only forwards to the secure address and is not for signing
					in. Typing https:// in front of the shortcut name fails, because the
					certificate belongs to the secure address.
				</p>
			) : (
				<p className="hub-caption" role="note">
					This page was opened at{" "}
					<span className="wrap-anywhere">{current}</span>, which is not the
					configured sign-in address. Passkeys and sign-in work only at the
					address above.
				</p>
			)}
		</section>
	);
}

/** Admin-only connection pairing, manual check and removal panel. */
export function Connections({ model }: { model: Model }) {
	const [form, setForm] = useState<{ driver: Driver; provider?: Provider }>();

	if (model.sample || !model.isAdmin) {
		return (
			<section className="hub-card space-y-2">
				<h2 className="hub-heading">Connections</h2>
				<p className="hub-caption">Administrator access is required.</p>
			</section>
		);
	}

	return (
		<>
			{!form && model.signInOrigin && (
				<SignInAddress
					configured={model.signInOrigin}
					current={
						typeof window === "undefined"
							? model.signInOrigin
							: window.location.origin
					}
				/>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="hub-caption">
					Read-only checks · Automatic checks stay off unless you pick an
					interval · Credentials stay encrypted on your server
				</p>
				<Button
					type="button"
					variant="outline"
					className="h-11"
					disabled={model.busy}
					onClick={() => void model.load()}
				>
					<RefreshCw aria-hidden />
					Reload list
				</Button>
			</div>
			{model.canSave === false && (
				<p
					id="connections-key-note"
					className="text-sm text-(--ancharr-warning)"
				>
					Configure ANCHARR_MASTER_KEY on the server before pairing credentialed
					services.
				</p>
			)}
			<output id="connections-status" className="text-sm empty:hidden">
				{model.busy ? "Updating connections…" : model.notice}
			</output>
			{!form && model.failed && (
				<section
					id="connections-failed"
					className="hub-card space-y-2"
					role="alert"
				>
					<h2 className="hub-heading">Connections unavailable</h2>
					<p className="hub-caption">
						The saved connection list could not be loaded, so pairing is paused.
						Select Reload list to try again.
					</p>
				</section>
			)}
			{!form &&
				!model.failed &&
				!model.busy &&
				model.providers.length === 0 && (
					<section className="hub-card space-y-1">
						<h2 className="hub-heading">No connections yet</h2>
						<p className="hub-caption">
							Choose a service below to pair a read-only connection. Nothing is
							contacted until you select Check.
						</p>
					</section>
				)}
			{!form &&
				!model.failed &&
				model.providers.map((item) => {
					const health = connectionHealth(item);
					return (
						<section
							className="hub-card space-y-3"
							key={item.id}
							aria-label={item.name}
						>
							<div className="flex flex-wrap items-center justify-between gap-3">
								<div className="hub-row">
									<DriverIcon driver={item.driver} />
									<span className="min-w-0">
										<strong className="block">{item.name}</strong>
										<span className="hub-caption">
											{driverLabels[item.driver]} · {item.baseUrl}
										</span>
									</span>
								</div>
								<Health provider={item} />
							</div>
							{item.reading && (
								<p className="hub-caption wrap-anywhere">
									{item.reading.detail}
								</p>
							)}
							{health.state !== "ok" && (
								<p className="hub-caption">{health.hint}</p>
							)}
							{!item.reading?.ok && pairingPreflight[item.driver] && (
								<ul className="hub-caption list-disc space-y-1 pl-5">
									{pairingPreflight[item.driver]?.map((line) => (
										<li key={line}>{line}</li>
									))}
								</ul>
							)}
							<ScheduleControl provider={item} model={model} />
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									className="h-11"
									disabled={model.busy}
									aria-describedby={
										model.busy ? "connections-status" : undefined
									}
									aria-label={`${health.action} ${item.name}`}
									onClick={() =>
										void model.change({ action: "poll", id: item.id })
									}
								>
									<RefreshCw aria-hidden />
									{health.action}
								</Button>
								<Button
									type="button"
									className="h-11"
									variant="outline"
									disabled={
										(item.driver !== "caddy" && !model.canSave) || model.busy
									}
									aria-describedby={
										item.driver !== "caddy" && !model.canSave
											? "connections-key-note"
											: model.busy
												? "connections-status"
												: undefined
									}
									aria-label={`Edit ${item.name}`}
									onClick={() => {
										setForm({ driver: item.driver, provider: item });
										window.scrollTo(0, 0);
									}}
								>
									<Pencil aria-hidden />
									Edit
								</Button>
								<Button
									type="button"
									className="h-11"
									variant="ghost"
									disabled={model.busy}
									aria-describedby={
										model.busy ? "connections-status" : undefined
									}
									aria-label={`Remove ${item.name}`}
									onClick={() => {
										if (
											window.confirm(
												`Remove ${item.name} and its stored credentials from Ancharr? The service itself stays unchanged.`,
											)
										) {
											void model.change({ action: "delete", id: item.id });
										}
									}}
								>
									<Trash2 aria-hidden />
									Remove
								</Button>
							</div>
						</section>
					);
				})}
			{form ? (
				<PairForm
					driver={form.driver}
					provider={form.provider}
					model={model}
					close={() => setForm(undefined)}
				/>
			) : (
				<div className="grid items-start gap-5 lg:grid-cols-2">
					{groups.map((group) => (
						<section key={group.title} className="space-y-3">
							<h2 className="hub-heading">{group.title}</h2>
							<div className="hub-list divide-y">
								{group.items.map((driver) => {
									const disabled =
										model.busy ||
										model.failed ||
										(driver !== "caddy" &&
											driver !== "docker" &&
											!nasDrivers.includes(driver) &&
											!model.canSave);
									return (
										<button
											type="button"
											key={driver}
											className="hub-row min-h-16 w-full py-3 disabled:opacity-60"
											disabled={disabled}
											aria-describedby={
												!disabled
													? undefined
													: model.failed
														? "connections-failed"
														: model.busy
															? "connections-status"
															: "connections-key-note"
											}
											onClick={() => {
												setForm({ driver });
												window.scrollTo(0, 0);
											}}
										>
											<DriverIcon driver={driver} />
											<span className="min-w-0 grow">
												<strong>{driverLabels[driver]}</strong>
												<span className="hub-caption block">
													{capabilities[driver]}
												</span>
											</span>
											<Plus className="size-5 text-primary" aria-hidden />
										</button>
									);
								})}
							</div>
						</section>
					))}
				</div>
			)}
		</>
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
		kinds: ["stream", "transfer", "request", "drive"],
		drivers,
	},
	devices: {
		title: "Storage and nodes",
		kinds: ["drive", "device"],
		drivers: ["tailscale", ...nasDrivers],
	},
	network: {
		title: "Network readings",
		kinds: ["dns", "device", "route"],
		drivers: networkDrivers,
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
		kinds: ["stream", "upcoming", "missing"],
		drivers: ["plex", "tautulli", "radarr", "sonarr", "lidarr"],
	},
	downloads: {
		title: "Download queue",
		kinds: ["transfer"],
		drivers: ["sabnzbd", "nzbget", "radarr", "sonarr", "lidarr"],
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
					item.reading?.items.some((entry) => kinds.includes(entry.kind)),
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
						.filter((item) => kinds.includes(item.kind))
						.map((item) => ({ item, provider }))
				: [],
		);
	const failed = sources.filter((item) => item.reading && !item.reading.ok);
	const pending = sources.filter((item) => !item.reading);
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
					{pending.length > 0 && (
						<p className="hub-caption">
							Not checked yet · {pending.map((item) => item.name).join(", ")}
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
									onClick={() =>
										inspect(item.name, [
											["Source", provider.name],
											["Type", item.kind],
											["Status", item.status],
											["Details", item.detail],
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
											...Object.entries(item.labels ?? {}),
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
					{nas.length > 0 && <NasReadings sources={nas} inspect={inspect} />}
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
