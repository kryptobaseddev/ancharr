import {
	ArrowDown,
	ArrowUp,
	Boxes,
	Globe,
	Layers,
	Lock,
	MonitorPlay,
	Play,
	Server,
} from "lucide-react";
import type { ReactNode } from "react";
import {
	type HubHost,
	type HubService,
	needsAttention,
	temperatures,
	trafficCurves,
} from "./hub-data";

export type Fields = [string, string | undefined][];
export type Inspect = (name: string, fields: Fields) => void;

export function Details({ fields }: { fields: [string, ReactNode][] }) {
	return (
		<dl className="hub-fields">
			{fields.map(
				([title, value]) =>
					value && (
						<div key={title}>
							<dt>{title}</dt>
							<dd>{value}</dd>
						</div>
					),
			)}
		</dl>
	);
}

export function Meter({
	percent,
	color = "var(--primary)",
}: {
	percent: number;
	color?: string;
}) {
	return (
		<div aria-hidden className="hub-meter">
			<div style={{ width: `${percent}%`, backgroundColor: color }} />
		</div>
	);
}

export function StoragePanel({
	host,
	sample,
	inspect,
	select,
}: {
	host: HubHost;
	sample: boolean;
	inspect: Inspect;
	select: (host: HubHost) => void;
}) {
	const warning = needsAttention(host);
	const drives = host.drives ?? [];
	const volume = host.volumes?.[0];
	const example = sample && host.id === "nas";
	return (
		<section className="hub-card storage-panel">
			<div className="flex items-center justify-between gap-2">
				<button
					type="button"
					className="min-w-0 text-left hover:text-primary"
					onClick={() => select(host)}
				>
					<h2 className="hub-heading truncate">{host.name}</h2>
					<p className="hub-caption mt-1 hidden truncate md:block">
						{host.os ?? host.role}　·　{host.ip}
					</p>
				</button>
				<span className={warning ? "hub-status warn" : "hub-status"}>
					{warning
						? "Check storage"
						: example
							? "Healthy"
							: (host.status ?? "Recorded")}
				</span>
			</div>
			{drives.length > 0 ? (
				<div className="hub-bays">
					{drives.map((d, i) => {
						const id = d.bay;
						const label = `Bay ${id}`;
						const temp = example ? temperatures[i] : undefined;
						return (
							<button
								type="button"
								key={id}
								aria-label={`${label}, ${d.status ?? "status unknown"}`}
								className={d.status === "healthy" ? "" : "warn"}
								onClick={() =>
									inspect(label, [
										["Device", host.name],
										["Status", d.status ?? "Needs pairing"],
										["Model", d.model],
										["Capacity", d.size],
										["Serial", d.serial],
										["Pool", d.pool],
										["Temperature", temp ? `${temp} °C` : "No reading"],
										["SMART", example ? "Passed" : "No reading"],
										[
											"History",
											example
												? `Last hour · ${(temp ?? 35) - 1}–${(temp ?? 35) + 1} °C`
												: "No measurements yet",
										],
									])
								}
							>
								<span>{id.match(/\d+$/)?.[0].padStart(2, "0") ?? id}</span>
								{temp && <strong>{temp}°</strong>}
								<i />
							</button>
						);
					})}
				</div>
			) : (
				<p className="hub-caption my-5">
					{host.statusNote || "No bay readings recorded."}
				</p>
			)}
			{example ? (
				<>
					<div className="mb-3 flex items-center justify-between text-sm font-medium">
						<span>18.4 TB of 32 TB</span>
						<span className="text-primary md:hidden">58%</span>
						<span className="hidden font-normal text-(--ancharr-secondary) md:inline">
							13.6 TB free
						</span>
					</div>
					<Meter percent={57.5} />
				</>
			) : (
				<p className="text-sm wrap-anywhere">
					{[volume?.name, volume?.capacity, volume?.state]
						.filter(Boolean)
						.join(" · ") || host.ip}
				</p>
			)}
		</section>
	);
}

export function Traffic() {
	return (
		<section className="hub-card hub-traffic">
			<div className="hidden items-center justify-between md:flex">
				<h2 className="hub-heading">Network traffic</h2>
				<span className="hub-caption">Last hour</span>
			</div>
			<div className="flex justify-between gap-2 text-[clamp(1rem,4.8vw,1.25rem)] font-semibold tracking-tight md:mt-3 md:justify-start md:gap-6 md:text-lg">
				<div>
					<span className="hub-caption block md:hidden">Down</span>
					<span className="text-primary">
						<ArrowDown aria-hidden className="hidden size-4 md:inline" />
						84.2 Mbps
					</span>
				</div>
				<div>
					<span className="hub-caption block md:hidden">Up</span>
					<span className="text-(--ancharr-blue)">
						<ArrowUp aria-hidden className="hidden size-4 md:inline" />
						12.6 Mbps
					</span>
				</div>
				<div className="md:hidden">
					<span className="hub-caption block">Latency</span>9 ms
				</div>
			</div>
			<svg
				aria-hidden="true"
				className="my-2 hidden h-[98px] w-full md:block"
				viewBox="0 0 528 98"
				preserveAspectRatio="none"
			>
				{[20, 40, 60, 80].map((y) => (
					<path
						key={y}
						d={`M0 ${y}H528`}
						stroke="#333D47"
						strokeDasharray="4 4"
					/>
				))}
				{trafficCurves.map((d, i) => (
					<g key={d} color={i ? "var(--ancharr-blue)" : "var(--primary)"}>
						<path d={`${d}L528 98 H0 Z`} fill="currentColor" opacity=".08" />
						<path
							d={d}
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinejoin="round"
							vectorEffect="non-scaling-stroke"
						/>
					</g>
				))}
			</svg>
			<div className="hidden justify-between text-xs text-muted-foreground md:flex">
				{["14:00", "14:15", "14:30", "14:45", "15:00"].map((t) => (
					<span key={t}>{t}</span>
				))}
			</div>
		</section>
	);
}

export function ServiceTile({
	service,
	sample,
	select,
	container = false,
}: {
	service: HubService;
	sample: boolean;
	select: (service: HubService) => void;
	container?: boolean;
}) {
	const name = service.name.toLowerCase();
	const Icon = container
		? Boxes
		: name === "plex"
			? Play
			: service.category === "Media"
				? MonitorPlay
				: /dns|technitium/.test(name)
					? Globe
					: /caddy|proxy/.test(name)
						? Lock
						: service.category === "Automation"
							? Layers
							: Server;
	const tone = /plex|radarr/.test(name)
		? "warning"
		: name === "jellyfin"
			? "purple"
			: /dns|technitium/.test(name)
				? "accent"
				: "blue";
	return (
		<button type="button" onClick={() => select(service)} className="hub-row">
			<span className="hub-icon" style={{ color: `var(--ancharr-${tone})` }}>
				<Icon aria-hidden />
			</span>
			<span className="min-w-0">
				<strong className="block truncate">
					{container ? service.container : service.name}
				</strong>
				<span className="hub-caption block truncate">
					{container ? service.name : sample ? "Online" : service.category}
				</span>
			</span>
		</button>
	);
}
