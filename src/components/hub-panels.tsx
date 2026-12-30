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
import type { CSSProperties, ReactNode } from "react";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { saysTrouble } from "#/lib/routines/catalog";
import { samplePoolUsage, sampleServiceState } from "#/lib/routines/sample";
import { relativeTime } from "./briefing";
import { connectionHealth } from "./connection-health";
import {
	type HubHost,
	type HubService,
	needsAttention,
	temperatures,
	trafficCurves,
} from "./hub-data";

const STORAGE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

/** Formats a reported byte count into compact SI units (e.g. "18.4 TB", "32 TB"). */
export function formatStorageBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < STORAGE_UNITS.length - 1) {
		value /= 1000;
		unit += 1;
	}
	if (unit === 0) return `${Math.round(value)} B`;
	const rounded = Math.round(value * 10) / 10;
	if (rounded >= 1000 && unit < STORAGE_UNITS.length - 1) {
		return `1 ${STORAGE_UNITS[unit + 1]}`;
	}
	const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
	return `${text} ${STORAGE_UNITS[unit]}`;
}

export interface StorageCapacity {
	usedBytes: number;
	totalBytes: number;
	percent: number;
	text: string;
}

function parseNonNegInt(raw?: string): number | undefined {
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Reads reported used/total bytes from a storage reading; returns undefined if either is absent or invalid. */
export function readingCapacity(
	item: Pick<ReadingItem, "labels">,
): StorageCapacity | undefined {
	const usedBytes = parseNonNegInt(item.labels?.usedBytes);
	const totalBytes = parseNonNegInt(item.labels?.totalBytes);
	if (
		usedBytes === undefined ||
		totalBytes === undefined ||
		totalBytes <= 0 ||
		usedBytes > totalBytes
	)
		return undefined;
	return {
		usedBytes,
		totalBytes,
		percent: Math.round((usedBytes / totalBytes) * 100),
		text: `${formatStorageBytes(usedBytes)} of ${formatStorageBytes(totalBytes)}`,
	};
}

/** Reads a reported disk temperature in °C from labels or the adapter's formatted detail segment. */
export function diskTemperatureC(
	item: Pick<ReadingItem, "detail" | "labels">,
): number | undefined {
	const labeled = item.labels?.temperatureC;
	if (labeled && /^-?\d+$/.test(labeled)) {
		const value = Number(labeled);
		if (Number.isFinite(value) && value >= -40 && value <= 150) return value;
	}
	if (!item.detail) return undefined;
	for (const part of item.detail.split(" · ")) {
		const match = /^(-?\d+)\s*°C$/.exec(part.trim());
		if (match) {
			const value = Number(match[1]);
			if (Number.isFinite(value) && value >= -40 && value <= 150) return value;
		}
	}
	return undefined;
}

const bayIndex = (raw: string): number | undefined => {
	const match = /^(?:bay|drive|disk|slot)?\s*#?\s*0*(\d+)$/i.exec(raw.trim());
	return match ? Number(match[1]) : undefined;
};

const diskSlotIndex = (raw: string): number | undefined => {
	const match = /^(?:bay|drive|disk|slot|sata|sas)\s*#?\s*0*(\d+)$/i.exec(
		raw.trim(),
	);
	return match ? Number(match[1]) : undefined;
};

const shortDiskBayLabel = (name: string): string => {
	const match = /^(?:bay|drive|disk|slot)\s*#?\s*0*(\d+)$/i.exec(name.trim());
	return match ? match[1].padStart(2, "0") : name;
};

/**
 * Matches one recorded drive bay to a reported NAS disk reading by explicit device path,
 * exact name, or unique numbered bay/drive/slot label. Never guesses by array index.
 */
export function matchDiskForBay(
	drive: { bay: string; dev?: string },
	disks: ReadingItem[],
): ReadingItem | undefined {
	if (!disks.length) return undefined;
	if (drive.dev) {
		const devBase = drive.dev
			.trim()
			.replace(/^\/dev\//i, "")
			.toLowerCase();
		const byDev = disks.filter(
			(disk) => disk.name.trim().toLowerCase() === devBase,
		);
		if (byDev.length === 1) return byDev[0];
	}
	const bayLower = drive.bay.trim().toLowerCase();
	const byExact = disks.filter(
		(disk) => disk.name.trim().toLowerCase() === bayLower,
	);
	if (byExact.length === 1) return byExact[0];
	const num = bayIndex(drive.bay);
	if (num === undefined) return undefined;
	const byNumber = disks.filter((disk) => diskSlotIndex(disk.name) === num);
	return byNumber.length === 1 ? byNumber[0] : undefined;
}

export function collectNasDriveItems(providers: Provider[] = []) {
	const disks: ReadingItem[] = [];
	const storage: ReadingItem[] = [];
	for (const provider of providers) {
		if (!provider.reading?.ok) continue;
		for (const item of provider.reading.items) {
			if (item.kind !== "drive") continue;
			if (item.labels?.type === "drive") disks.push(item);
			else storage.push(item);
		}
	}
	return { disks, storage };
}

/** Whether the record of a device or a live reading of its storage says that something is wrong. */
export function storageTrouble(host: HubHost, nas: Provider[]): boolean {
	const { disks, storage } = collectNasDriveItems(nas);
	return (
		needsAttention(host) ||
		[...disks, ...storage].some(({ status }) => saysTrouble(status))
	);
}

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
	providers = [],
	inspect,
	select,
}: {
	host: HubHost;
	sample: boolean;
	/** Matched NAS providers for this host (ignored in sample mode). */
	providers?: Provider[];
	inspect: Inspect;
	select: (host: HubHost) => void;
}) {
	const example = sample && host.id === "nas";
	const examplePool = example ? readingCapacity(samplePoolUsage) : undefined;
	const { disks: nasDisks, storage: nasStorage } = sample
		? { disks: [] as ReadingItem[], storage: [] as ReadingItem[] }
		: collectNasDriveItems(providers);
	const reportedStorage = nasStorage.filter(
		(item) =>
			item.progress !== undefined || readingCapacity(item) !== undefined,
	);
	// Each export has its own time; the oldest one says how far these numbers can be trusted.
	const reportedAt = [...nasDisks, ...reportedStorage].length
		? providers
				.flatMap(({ reading }) =>
					reading?.ok
						? [
								reading.items.find(({ labels }) => labels?.exported)?.labels
									?.exported ?? reading.checkedAt,
							]
						: [],
				)
				.sort()[0]
		: undefined;
	const warning = storageTrouble(host, sample ? [] : providers);
	const drives = host.drives ?? [];
	const volume = host.volumes?.[0];
	const bayCount = drives.length || nasDisks.length;
	const bayColumns = Math.min(Math.max(bayCount, 1), 8);
	return (
		<section className="hub-card storage-panel">
			<div className="flex flex-wrap items-center justify-between gap-2 @min-[280px]:flex-nowrap">
				<div className="min-w-0">
					<h2 className="hub-heading">
						<button
							type="button"
							className="block min-h-11 max-w-full wrap-anywhere text-left hover:text-primary md:min-h-0"
							onClick={() => select(host)}
						>
							{host.name}
						</button>
					</h2>
					<p className="hub-caption mt-1 hidden wrap-anywhere md:block">
						{host.os ?? host.role}　·　{host.ip}
					</p>
				</div>
				<span
					className={warning ? "hub-status warn" : "hub-status"}
					data-urgent={warning || undefined}
				>
					{warning
						? "Check storage"
						: example
							? "Healthy"
							: (host.status ?? "Recorded")}
				</span>
			</div>
			{drives.length > 0 ? (
				<div
					className="hub-bays"
					style={{ "--bays": bayColumns } as CSSProperties}
				>
					{drives.map((d, i) => {
						const id = d.bay;
						const label = `Bay ${id}`;
						const matched = example ? undefined : matchDiskForBay(d, nasDisks);
						const temp = example
							? temperatures[i]
							: matched
								? diskTemperatureC(matched)
								: undefined;
						const reportedWarn = matched ? saysTrouble(matched.status) : false;
						const bayWarn = d.status !== "healthy" || reportedWarn;
						const status = reportedWarn
							? matched?.status
							: (d.status ?? matched?.status);
						return (
							<button
								type="button"
								key={id}
								aria-label={`${label}, ${status ?? "status unknown"}${temp !== undefined ? `, ${temp} °C` : ""}`}
								className={bayWarn ? "warn" : ""}
								data-urgent={reportedWarn || saysTrouble(d.status) || undefined}
								onClick={() =>
									inspect(label, [
										["Device", host.name],
										["Status", status ?? "Needs pairing"],
										["Model", d.model],
										["Capacity", d.size],
										["Serial", d.serial],
										["Pool", d.pool],
										[
											"Temperature",
											temp !== undefined ? `${temp} °C` : undefined,
										],
										["SMART", example ? "Passed" : undefined],
										[
											"History",
											example
												? `Last hour · ${(temp ?? 35) - 1}–${(temp ?? 35) + 1} °C`
												: undefined,
										],
									])
								}
							>
								<span>{id.match(/\d+$/)?.[0].padStart(2, "0") ?? id}</span>
								{temp !== undefined && <strong>{temp}°</strong>}
								<i />
							</button>
						);
					})}
				</div>
			) : nasDisks.length > 0 ? (
				<div
					className="hub-bays"
					style={{ "--bays": bayColumns } as CSSProperties}
				>
					{nasDisks.map((disk) => {
						const temp = diskTemperatureC(disk);
						const diskWarn = saysTrouble(disk.status);
						return (
							<button
								type="button"
								key={disk.id}
								aria-label={`Disk ${disk.name}, ${disk.status}${temp !== undefined ? `, ${temp} °C` : ""}`}
								className={diskWarn ? "warn" : ""}
								data-urgent={diskWarn || undefined}
								onClick={() =>
									inspect(disk.name, [
										["Device", host.name],
										["Status", disk.status],
										[
											"Temperature",
											temp !== undefined ? `${temp} °C` : undefined,
										],
										["Details", disk.detail],
									])
								}
							>
								<span className="max-w-full truncate px-1">
									{shortDiskBayLabel(disk.name)}
								</span>
								{temp !== undefined && <strong>{temp}°</strong>}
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
			{examplePool ? (
				<>
					<div className="mb-3 flex flex-wrap items-center justify-between gap-x-2 text-sm font-medium">
						<span>{examplePool.text}</span>
						<span className="text-primary md:hidden">
							{samplePoolUsage.progress}%
						</span>
						<span className="hidden font-normal text-(--ancharr-secondary) md:inline">
							{formatStorageBytes(
								examplePool.totalBytes - examplePool.usedBytes,
							)}{" "}
							free
						</span>
					</div>
					<Meter percent={samplePoolUsage.progress} />
				</>
			) : reportedStorage.length > 0 ? (
				<div className="space-y-3">
					{reportedStorage.map((item) => {
						const cap = readingCapacity(item);
						const pct = item.progress ?? cap?.percent;
						const itemWarn = saysTrouble(item.status);
						return (
							<div
								key={item.id}
								data-storage-volume={item.name}
								data-urgent={itemWarn || undefined}
								className="space-y-2"
							>
								{reportedStorage.length > 1 && cap && (
									<p className="hub-caption truncate">{item.name}</p>
								)}
								<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-sm font-medium">
									<span className="min-w-0 wrap-anywhere">
										{cap ? cap.text : item.name}
									</span>
									{pct !== undefined && (
										<span
											className={
												itemWarn ? "text-(--ancharr-warning)" : "text-primary"
											}
										>
											{pct}%
											{cap && (
												<span className="hidden font-normal text-(--ancharr-secondary) md:inline">
													{" · "}
													{formatStorageBytes(cap.totalBytes - cap.usedBytes)}{" "}
													free
												</span>
											)}
										</span>
									)}
								</div>
								{pct !== undefined && (
									<Meter
										percent={Math.min(100, Math.max(0, pct))}
										color={
											itemWarn ? "var(--ancharr-warning)" : "var(--primary)"
										}
									/>
								)}
							</div>
						);
					})}
				</div>
			) : (
				<p
					className="text-sm wrap-anywhere"
					data-urgent={saysTrouble(volume?.state) || undefined}
				>
					{[volume?.name, volume?.capacity, volume?.state]
						.filter(Boolean)
						.join(" · ") || host.ip}
				</p>
			)}
			{reportedAt && (
				<p className="hub-caption mt-3">
					Reported {new Date(reportedAt).toLocaleString()}
				</p>
			)}
		</section>
	);
}

const reportedRate = (raw?: string): number | undefined => {
	if (!raw || !/^\d+$/.test(raw)) return;
	const value = Number(raw);
	return Number.isSafeInteger(value) ? value : undefined;
};

/** The last saved speed, summed over the systems that still reported with the newest one. */
function currentTraffic(providers: Provider[], now: number) {
	return providers
		.flatMap((provider) => {
			if (provider.driver !== "beszel" || !provider.reading?.ok) return [];
			const rates = provider.reading.items.flatMap(({ labels }) => {
				const upload = reportedRate(labels?.networkUploadBytesPerSecond);
				const download = reportedRate(labels?.networkDownloadBytesPerSecond);
				const at = Date.parse(labels?.networkAt ?? "");
				return upload === undefined ||
					download === undefined ||
					Number.isNaN(at)
					? []
					: [{ upload, download, at }];
			});
			const at = Math.max(...rates.map((rate) => rate.at));
			// A computer that went off keeps its last speed in Beszel for a while.
			const current = rates.filter((rate) => at - rate.at <= 5 * 60_000);
			return current.length
				? [
						{
							upload: current.reduce((sum, rate) => sum + rate.upload, 0),
							download: current.reduce((sum, rate) => sum + rate.download, 0),
							at,
							source: provider.name,
							history: providerTrafficHistory(provider),
							systems: current.length,
							old:
								connectionHealth(provider, now).state !== "ok" ||
								Date.parse(provider.reading.checkedAt) - at > 10 * 60_000,
						},
					]
				: [];
		})
		.sort((a, b) => b.at - a.at)[0];
}

interface TrafficHistory {
	at: number;
	points: { upload: number | null; download: number | null }[];
}

const decodeNetworkHistory = (raw?: string): (number | null)[] | undefined => {
	if (!raw || !/^(?:[0-9a-f]{2}){60}$/.test(raw)) return undefined;
	return Array.from({ length: 60 }, (_, index) => {
		const value = Number.parseInt(raw.slice(index * 2, index * 2 + 2), 16);
		if (value === 255) return null;
		return value === 0 ? 0 : 2 ** (value / 7) - 1;
	});
};

function providerTrafficHistory(
	provider: Provider,
): TrafficHistory | undefined {
	if (provider.driver !== "beszel" || !provider.reading?.ok) return undefined;
	const histories = provider.reading.items.flatMap(({ labels }) => {
		const at = Date.parse(labels?.networkHistoryAt ?? "");
		const upload = decodeNetworkHistory(labels?.networkUploadHistory);
		const download = decodeNetworkHistory(labels?.networkDownloadHistory);
		// One that was off all hour has nothing to add, and no gap to make.
		return Number.isFinite(at) &&
			upload?.some((value) => value !== null) &&
			download
			? [{ at, upload, download }]
			: [];
	});
	const latest = histories.sort((a, b) => b.at - a.at)[0];
	if (!latest) return undefined;
	const points: TrafficHistory["points"] = Array.from({ length: 60 }, () => ({
		upload: null,
		download: null,
	}));
	const systems = histories
		.filter(({ at }) => at === latest.at)
		.map((history) => {
			const last =
				59 - [...history.upload].reverse().findIndex((value) => value !== null);
			// Up to five minutes behind it still counts as running, as in the speed above.
			return { ...history, last: last >= 54 ? 59 : last };
		});
	points.forEach((point, index) => {
		// A computer that went off leaves the sum; one that only missed a minute makes it a gap.
		const running = systems.filter(({ last }) => last >= index);
		if (
			!running.length ||
			running.some(({ upload }) => typeof upload[index] !== "number")
		)
			return;
		point.upload = running.reduce((sum, s) => sum + (s.upload[index] ?? 0), 0);
		point.download = running.reduce(
			(sum, s) => sum + (s.download[index] ?? 0),
			0,
		);
	});
	return points.some(({ upload }) => upload !== null)
		? { at: latest.at, points }
		: undefined;
}

function historyPaths(
	points: TrafficHistory["points"],
	key: "upload" | "download",
	max: number,
) {
	const paths: string[] = [];
	let path = "";
	let last = "";
	const finish = () => {
		if (!path) return;
		paths.push(path.includes("L") ? path : `${path}L${last}`);
		path = "";
	};
	points.forEach((point, index) => {
		const value = point[key];
		if (value === null) {
			finish();
			return;
		}
		const x = ((index * 528) / 59).toFixed(2);
		const y = (94 - (value / max) * 84).toFixed(2);
		last = `${x} ${y}`;
		path += `${path ? "L" : "M"}${last}`;
	});
	finish();
	return paths;
}

const trafficTime = (at: number) =>
	new Date(at).toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});

function TrafficChart({ history }: { history: TrafficHistory }) {
	const max = Math.max(
		1,
		...history.points.flatMap(({ upload, download }) => [
			upload ?? 0,
			download ?? 0,
		]),
	);
	return (
		<>
			<svg
				aria-label="Download and upload during the last hour"
				role="img"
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
				{(["download", "upload"] as const).map((key) => (
					<g
						key={key}
						color={
							key === "download" ? "var(--primary)" : "var(--ancharr-blue)"
						}
					>
						{historyPaths(history.points, key, max).map((d) => (
							<path
								key={d}
								data-series={key}
								d={d}
								fill="none"
								stroke="currentColor"
								strokeWidth="2"
								strokeLinecap="round"
								strokeLinejoin="round"
								vectorEffect="non-scaling-stroke"
							/>
						))}
					</g>
				))}
			</svg>
			<div className="hidden justify-between text-xs text-muted-foreground md:flex">
				<span>{trafficTime(history.at - 59 * 60_000)}</span>
				<span>{trafficTime(history.at)}</span>
			</div>
		</>
	);
}

export function Traffic({
	providers,
	now = Date.now(),
	open,
}: {
	providers: Provider[];
	now?: number;
	open?: () => void;
}) {
	const traffic = currentTraffic(providers, now);
	// The chart belongs to the speed above it, and is no "last hour" once it is older than that.
	const history =
		traffic?.history && now - traffic.history.at <= 60 * 60_000
			? traffic.history
			: undefined;
	const since = history?.points.findIndex(({ upload }) => upload !== null) ?? 0;
	return (
		<section
			className={open ? "hub-card relative" : "hub-card"}
			aria-labelledby="traffic-heading"
		>
			<div className="flex items-center justify-between gap-2">
				<h2 id="traffic-heading" className="hub-heading">
					Network traffic
				</h2>
				{history && (
					<span className="hub-caption hidden md:inline">
						{since > 2
							? `Since ${trafficTime(history.at - (59 - since) * 60_000)}`
							: "Last hour"}
					</span>
				)}
			</div>
			{traffic ? (
				<>
					<dl className="mt-3 flex flex-wrap gap-x-6 gap-y-3 text-lg font-semibold tracking-tight">
						<div>
							<dt className="hub-caption">Download</dt>
							<dd className="text-primary">
								{formatStorageBytes(traffic.download)}/s
							</dd>
						</div>
						<div>
							<dt className="hub-caption">Upload</dt>
							<dd className="text-(--ancharr-blue)">
								{formatStorageBytes(traffic.upload)}/s
							</dd>
						</div>
					</dl>
					<p className="hub-caption mt-3 wrap-anywhere">
						{traffic.source} · {traffic.systems}{" "}
						{traffic.systems === 1
							? "device"
							: "devices, including traffic between them"}{" "}
						· Reported {relativeTime(new Date(traffic.at).toISOString(), now)}
						{traffic.old && (
							<span className="text-(--ancharr-warning)"> · Out of date</span>
						)}
					</p>
				</>
			) : (
				<p className="hub-caption mt-3">
					{providers.some((provider) => provider.driver === "beszel")
						? "The last Beszel check brought no network speed. Check the connection again."
						: "Connect Beszel to see download and upload speed."}
				</p>
			)}
			{history && <TrafficChart history={history} />}
			{open && (
				<button
					type="button"
					aria-label="Open network"
					data-traffic-network
					className="absolute inset-0 rounded-[inherit] md:hidden"
					onClick={open}
				/>
			)}
		</section>
	);
}

export function SampleTraffic({ open }: { open?: () => void } = {}) {
	return (
		<section
			className={
				open ? "hub-card hub-traffic relative" : "hub-card hub-traffic"
			}
		>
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
			{open && (
				<button
					type="button"
					aria-label="Open network"
					data-traffic-network
					className="absolute inset-0 rounded-[inherit] md:hidden"
					onClick={open}
				/>
			)}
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
				<strong className="block wrap-anywhere">
					{container ? service.container : service.name}
				</strong>
				<span className="hub-caption block wrap-anywhere">
					{container
						? service.name
						: sample
							? sampleServiceState.label
							: service.category}
				</span>
			</span>
		</button>
	);
}
