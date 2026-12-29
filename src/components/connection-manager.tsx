import {
	ChevronDown,
	ChevronRight,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
	type Driver,
	defaultIntervals,
	driverLabels,
	drivers,
	nameDrivers,
	offByDefault,
	type Provider,
	type ScheduleInterval,
	scheduleIntervals,
	scheduleLabels,
} from "#/lib/adapters/providers";
import { useOnlineStatus } from "#/lib/offline-status";
import { ApprovedRanges } from "./approved-ranges";
import {
	connectionHealth,
	isLoopbackHttpOrigin,
	pairingPreflight,
	signInAccess,
	signInLabels,
} from "./connection-health";
import {
	DriverIcon,
	Health,
	nasDrivers,
	networkDrivers,
	type useConnections,
} from "./connections";
import { connectionHash, revealOnce } from "./hub-navigation";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SecretInput } from "./ui/secret-input";

type Model = ReturnType<typeof useConnections>;

const capabilities: Record<Driver, string> = {
	technitium: "DNS zones",
	pihole: "Local DNS",
	adguard: "DNS protection, rewrites and DHCP leases",
	npm: "Proxy hosts",
	caddy: "Private routes",
	traefik: "HTTP routers, TLS state and backend upstreams",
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
	jellyfin: "Playback and library totals",
	"home-assistant": "Rooms and scenes",
	sabnzbd: "Download queue",
	nzbget: "Download queue",
	qbittorrent:
		"Download queue. Needs version 5.2 or newer and an API key from its WebUI options",
	synology: "Drive and storage pool health from your local export",
	ugreen: "Volume usage from your local export",
	beszel: "Host CPU, memory, disk and temperature via a read-only user",
	unifi: "Names and addresses of the devices on your network",
	opnsense: "Names and addresses of the devices on your network",
};

const networkDestinationDrivers = new Set<Driver>([
	"technitium",
	"caddy",
	"tailscale",
]);
const homeDrivers: Driver[] = [
	"docker",
	"beszel",
	"home-assistant",
	...nasDrivers,
];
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

export function PairForm({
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
	const [identity, password] = signInLabels[driver] ?? [];
	const emailIdentity = identity === "Email";
	const nasExport = nasDrivers.includes(driver);
	const optionalToken =
		driver === "docker" || driver === "traefik" || nasExport;
	const credential =
		password ??
		(driver === "pihole"
			? "Password"
			: nasExport
				? "Export bearer token"
				: "API token");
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
			...(driver === "home-assistant" && {
				homeStates: data.get("homeStates") === "on",
				homeRooms: data.get("homeRooms") === "on",
				homeNetwork: data.get("homeNetwork") === "on",
			}),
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
							: driver === "traefik"
								? "Address of your private Traefik API on a private port (for example port 8080 or behind a private Basic Auth router). Automatic discovery only detects unauthenticated APIs, so add Basic-Auth-protected Traefik manually here and prefer HTTPS on your LAN. Never expose the Traefik API to the internet."
								: driver === "beszel"
									? "Address of your private Beszel hub (default port 8090). Create a dedicated read-only user in Beszel, share only the systems you want Ancharr to monitor, and prefer HTTPS on your LAN."
									: driver === "adguard"
										? "Address of your private AdGuard Home web console (for example port 3000 or 80). Prefer HTTPS on your LAN so Basic Auth credentials stay encrypted."
										: nasExport
											? "Address of your own local export on a private address. Ancharr only reads /ancharr-nas-export.json there and never signs in to the NAS."
											: "Use a private RFC 1918 IPv4 address with protocol and port only. Use HTTPS for credentials."}
				</p>
				{driver !== "caddy" && (
					<div className="space-y-3" key={origin}>
						{identity && (
							<>
								<Label htmlFor="connection-user">
									{identity}
									{optionalToken ? " (optional)" : ""}
								</Label>
								<Input
									id="connection-user"
									name="identity"
									type={emailIdentity ? "email" : "text"}
									required={!keep && !optionalToken}
									autoComplete="off"
									className="h-11"
								/>
							</>
						)}
						<Label htmlFor="connection-token">
							{optionalToken ? `${credential} (optional)` : credential}
						</Label>
						<SecretInput
							id="connection-token"
							name="credential"
							required={!keep && !optionalToken}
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
								: driver === "traefik"
									? "Leave both blank if your private Traefik API has no Basic Auth middleware, or enter the Basic Auth username and password."
									: optionalToken
										? "Leave blank if your private read-only connector or export does not use a bearer token."
										: "Credentials are encrypted on the server. Use a read-only account."}
						</p>
					</div>
				)}
				{driver === "home-assistant" && (
					<label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
						<input
							type="checkbox"
							name="homeRooms"
							defaultChecked={provider?.homeRooms === true}
							className="mt-1 size-4 shrink-0 accent-primary"
							aria-describedby="home-rooms-hint"
						/>
						<span>
							<strong className="block">Group devices by room</strong>
							<span id="home-rooms-hint" className="hub-caption block">
								Choose this only if the token belongs to a Home Assistant
								administrator. Home Assistant counts any other token as a failed
								sign-in. Without it, devices are listed without rooms.
							</span>
						</span>
					</label>
				)}
				{driver === "home-assistant" && (
					<label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
						<input
							type="checkbox"
							name="homeNetwork"
							defaultChecked={provider?.homeNetwork === true}
							className="mt-1 size-4 shrink-0 accent-primary"
							aria-describedby="home-network-hint"
						/>
						<span>
							<strong className="block">
								Read network devices (needs an administrator token)
							</strong>
							<span id="home-network-hint" className="hub-caption block">
								Optional. If your router is connected to Home Assistant, Ancharr
								reads the names and addresses of the devices that are at home.
								Home Assistant counts any other token as a failed sign-in.
								Ancharr forgets the devices a day after the last check, so turn
								on automatic checks too.
							</span>
						</span>
					</label>
				)}
				{driver === "home-assistant" && (
					<label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
						<input
							type="checkbox"
							name="homeStates"
							defaultChecked={provider?.homeStates === true}
							className="mt-1 size-4 shrink-0 accent-primary"
							aria-describedby="home-states-hint"
						/>
						<span>
							<strong className="block">Save what devices are doing</strong>
							<span id="home-states-hint" className="hub-caption block">
								For example brightness, temperature, or whether a lock is open.
								Members, the assistant and agent keys can see it too. People and
								presence are never saved.
							</span>
						</span>
					</label>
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

export function ScheduleControl({
	provider,
	model,
}: {
	provider: Provider;
	model: Model;
}) {
	const id = `schedule-${provider.id}`;
	const schedule = provider.schedule;
	const select = useRef<HTMLSelectElement>(null);
	const [pressed, setPressed] = useState(false);
	// The pressed button is gone or was off meanwhile, and took the keyboard focus with it.
	useEffect(() => {
		if (!pressed || model.busy) return;
		setPressed(false);
		if (document.activeElement === document.body) select.current?.focus();
	}, [pressed, model.busy]);
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Label htmlFor={id} className="hub-caption">
				Automatic check
			</Label>
			<select
				ref={select}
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
			<ScheduleOffer
				provider={provider}
				model={model}
				done={() => setPressed(true)}
			/>
		</div>
	);
}

/** One press to the usual interval, for a connection that is checked too seldom or not at all. */
export function ScheduleOffer({
	provider,
	model,
	done,
}: {
	provider: Provider;
	model: Model;
	done: () => void;
}) {
	const suggested = defaultIntervals[provider.driver] ?? 60;
	const names = nameDrivers.has(provider.driver);
	const why = offByDefault[provider.driver];
	const every = provider.schedule?.intervalMinutes;
	// For names once a day is too rare as well: one late or failed check and they are gone.
	if (every && (!names || every < 1440)) return null;
	return (
		<div className="w-full space-y-2">
			<p className="hub-caption">
				{names
					? "Ancharr forgets device names a day after the last check."
					: why
						? `Automatic checks are off, because ${why}.`
						: "Automatic checks are off, so these readings grow old."}
			</p>
			<Button
				type="button"
				variant="outline"
				className="h-11"
				disabled={model.busy}
				aria-describedby={model.busy ? "connections-status" : undefined}
				aria-label={`Check ${scheduleLabels[suggested].toLowerCase()}: ${provider.name}`}
				onClick={async () => {
					const { id } = provider;
					// Checked at once too, so the names are back now and not in an hour.
					if (
						await model.change({
							action: "schedule",
							id,
							intervalMinutes: suggested,
						})
					)
						await model.change({ action: "poll", id });
					done();
				}}
			>
				Check {scheduleLabels[suggested].toLowerCase()}
			</Button>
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
					<span className="wrap-anywhere">{current}</span>. Open the address
					above to sign in.
				</p>
			) : (
				<p className="hub-caption" role="note">
					This page was opened at{" "}
					<span className="wrap-anywhere">{current}</span>, which is not the
					configured sign-in address. Passkeys and sign-in work only at the
					address above.
				</p>
			)}
			{configured.startsWith("https://") && (
				<p className="hub-caption">
					A local HTTP shortcut is optional. It helps devices on your network
					find the hub, only forwards to the secure address and is not for
					signing in. If it does not open, use the address above: the shortcut
					may not be set up, or your network may block local discovery. Typing
					https:// in front of the shortcut name fails, because the certificate
					belongs to the secure address.
				</p>
			)}
		</section>
	);
}

/** Admin-only connection pairing, manual check and removal panel. */
export function Connections({ model }: { model: Model }) {
	const [form, setForm] = useState<{ driver: Driver; provider?: Provider }>();
	const online = useOnlineStatus();
	const [reveal] = useState(revealOnce);
	const catalog = useRef<HTMLDetailsElement>(null);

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
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="hub-caption">
					Read-only checks · New connections are checked by themselves where
					that seldom notifies you; the others, once opened, say why not and
					offer it in one press · Credentials stay encrypted on your server
				</p>
				<div className="flex flex-wrap gap-2">
					{!form && model.providers.length > 0 && (
						<Button
							type="button"
							variant="outline"
							className="h-11"
							onClick={() => {
								if (!catalog.current) return;
								catalog.current.open = true;
								catalog.current.scrollIntoView();
								catalog.current
									.querySelector("summary")
									?.focus({ preventScroll: true });
							}}
						>
							<Plus aria-hidden />
							Add connection
						</Button>
					)}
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
				{!online ? "" : model.busy ? "Updating connections…" : model.notice}
			</output>
			<OfflineReadOnlyNotice message="Pairing, checking, editing, scheduling, and removing connections are disabled while offline." />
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
							Choose a service below to pair a read-only connection.
						</p>
					</section>
				)}
			{form ? (
				<PairForm
					driver={form.driver}
					provider={form.provider}
					model={model}
					close={() => setForm(undefined)}
				/>
			) : (
				<details
					ref={catalog}
					className="hub-card group scroll-mt-20"
					open={!model.busy && !model.failed && model.providers.length === 0}
				>
					<summary className="hub-row cursor-pointer list-none [&::-webkit-details-marker]:hidden">
						<span className="min-w-0 grow">
							<strong className="hub-heading block">Adapter catalog</strong>
							<span className="hub-caption block">
								{drivers.length} services you can connect
							</span>
						</span>
						<ChevronDown
							className="size-5 shrink-0 text-primary group-open:rotate-180"
							aria-hidden
						/>
					</summary>
					<div className="mt-4 grid items-start gap-5 lg:grid-cols-2">
						{groups.map((group) => (
							<section key={group.title} className="space-y-3">
								<h2 className="hub-heading">{group.title}</h2>
								<div className="hub-list divide-y">
									{group.items.map((driver) => {
										const disabled =
											model.busy ||
											model.failed ||
											(driver !== "caddy" &&
												driver !== "traefik" &&
												driver !== "docker" &&
												!nasDrivers.includes(driver) &&
												!model.canSave);
										const describedBy = !disabled
											? undefined
											: model.failed
												? "connections-failed"
												: model.busy
													? "connections-status"
													: "connections-key-note";
										const connected =
											!model.failed &&
											networkDestinationDrivers.has(driver) &&
											model.providers.some((item) => item.driver === driver);
										if (connected) {
											return (
												<div
													key={driver}
													className="flex min-h-16 items-center gap-2 py-3"
												>
													<a
														href="#network"
														className="hub-row min-w-0 grow py-1"
													>
														<DriverIcon driver={driver} />
														<span className="min-w-0 grow">
															<strong>{driverLabels[driver]}</strong>
															<span className="hub-caption block">
																Connected · {capabilities[driver]}
															</span>
														</span>
														<ChevronRight
															className="size-5 shrink-0 text-primary"
															aria-hidden
														/>
													</a>
													<Button
														type="button"
														variant="outline"
														className="h-11 shrink-0"
														disabled={disabled}
														aria-describedby={describedBy}
														aria-label={`Add ${driverLabels[driver]} connection`}
														onClick={() => {
															setForm({ driver });
															window.scrollTo(0, 0);
														}}
													>
														<Plus aria-hidden />
														Add
													</Button>
												</div>
											);
										}
										return (
											<button
												type="button"
												key={driver}
												className="hub-row min-h-16 w-full py-3 disabled:opacity-60"
												disabled={disabled}
												aria-describedby={describedBy}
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
												<Plus
													className="size-5 shrink-0 text-primary"
													aria-hidden
												/>
											</button>
										);
									})}
								</div>
							</section>
						))}
					</div>
				</details>
			)}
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
			{!form &&
				!model.failed &&
				model.providers.map((item) => {
					const health = connectionHealth(item);
					return (
						<section
							className="hub-card space-y-3"
							key={item.id}
							aria-label={item.name}
							tabIndex={-1}
							ref={
								typeof window !== "undefined" &&
								window.location.hash === `#${connectionHash(item.id)}`
									? reveal
									: undefined
							}
						>
							<details className="group">
								<summary className="hub-row cursor-pointer list-none [&::-webkit-details-marker]:hidden">
									<DriverIcon driver={item.driver} />
									<span className="min-w-0 grow">
										<strong className="block">{item.name}</strong>
										<span className="hub-caption block">
											{driverLabels[item.driver]}
										</span>
									</span>
									<ChevronDown
										className="size-5 shrink-0 text-primary group-open:rotate-180"
										aria-hidden
									/>
								</summary>
								<div className="mt-3 space-y-3">
									<p className="hub-caption wrap-anywhere">{item.baseUrl}</p>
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
								</div>
							</details>
							<Health provider={item} />
							<div className="flex flex-wrap gap-2">
								{networkDestinationDrivers.has(item.driver) && (
									<Button asChild variant="outline" className="h-11">
										<a
											href="#network"
											aria-label={`Open Network for ${item.name}`}
										>
											Open Network
										</a>
									</Button>
								)}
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
										(item.driver !== "caddy" &&
											item.driver !== "traefik" &&
											!model.canSave) ||
										model.busy
									}
									aria-describedby={
										item.driver !== "caddy" &&
										item.driver !== "traefik" &&
										!model.canSave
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
			{!form && model.userId && (
				<>
					<ApprovedRanges userId={model.userId} />
					<section className="hub-card space-y-3" aria-labelledby="setups">
						<header>
							<h2 id="setups" className="hub-heading">
								Setup
							</h2>
							<p className="hub-caption">
								See what setup recorded, undo it, or scan your network again.
							</p>
						</header>
						<Button asChild variant="outline" className="min-h-11">
							<a href="#welcome">Open setup and its report</a>
						</Button>
					</section>
				</>
			)}
			{!form && (
				<Button asChild variant="outline" className="min-h-11 w-full">
					<a href="#services">Review media services</a>
				</Button>
			)}
		</>
	);
}
