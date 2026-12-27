import { ChevronRight, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import {
	driverLabels,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
import { cn } from "#/lib/utils";
import {
	diskTemperatureC,
	type Inspect,
	Meter,
	readingCapacity,
} from "./hub-panels";

/** Same limit the NAS adapter uses when it reads an export (nas.server.ts). */
export const NAS_STALE_AFTER_MS = 15 * 60_000;
/** Clock drift allowed before an export time counts as "in the future". */
const FUTURE_TOLERANCE_MS = 60_000;

export type NasFreshness =
	| { state: "missing" }
	| { state: "fresh" | "stale" | "future"; exported: string; ageMs: number };

/** Freshness of the export itself (labels.exported), not of Ancharr's last check. */
export function nasFreshness(items: ReadingItem[], now: number): NasFreshness {
	const exported = items.find((item) => item.labels?.exported)?.labels
		?.exported;
	const time = exported ? Date.parse(exported) : Number.NaN;
	if (!exported || Number.isNaN(time)) return { state: "missing" };
	const ageMs = now - time;
	if (ageMs < -FUTURE_TOLERANCE_MS) return { state: "future", exported, ageMs };
	return {
		state: ageMs > NAS_STALE_AFTER_MS ? "stale" : "fresh",
		exported,
		ageMs,
	};
}

function span(ms: number): string {
	const minutes = Math.floor(Math.abs(ms) / 60_000);
	if (minutes < 1) return "under a minute";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours} h`;
	return `${Math.floor(hours / 24)} days`;
}

export function freshnessText(freshness: NasFreshness): string {
	switch (freshness.state) {
		case "missing":
			return "Export time missing · freshness unknown";
		case "future":
			return `Export time is ${span(freshness.ageMs)} ahead of this device's clock`;
		case "stale":
			return `Stale export · exported ${span(freshness.ageMs)} ago`;
		default:
			return `Exported ${span(freshness.ageMs)} ago`;
	}
}

/** Exported states that need attention; anything else is shown without a warning. */
const ATTENTION = /degraded|warning|critical|fail|crash|disconnect/i;
export const needsAttention = (status: string): boolean =>
	ATTENTION.test(status);

/** Splits one export into disks, pools/volumes and failed collectors, as exported. */
export function groupNasItems(items: ReadingItem[]) {
	const type = (item: ReadingItem) => item.labels?.type;
	return {
		disks: items.filter(
			(item) => item.kind === "drive" && type(item) === "drive",
		),
		storage: items.filter(
			(item) => item.kind === "drive" && type(item) !== "drive",
		),
		collectors: items.filter(
			(item) => item.kind === "missing" && type(item) === "collector",
		),
	};
}

const kindLabel = (item: ReadingItem) =>
	item.kind === "missing"
		? "Collector"
		: item.labels?.type === "drive"
			? "Disk"
			: item.labels?.type === "volume"
				? "Volume"
				: "Storage pool";

const local = (iso: string) => new Date(iso).toLocaleString();

/** Re-reads the clock when the view opens and each minute while it stays open. */
function useNow(fixed?: number) {
	const [now, setNow] = useState(() => fixed ?? Date.now());
	useEffect(() => {
		if (fixed !== undefined) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [fixed]);
	return now;
}

/**
 * Read-only storage detail for paired Synology DSM and UGREEN UGOS exports, one block per source.
 * Shows only exported disks, pools, volumes and failed collectors; no bays, hosts or health are inferred.
 */
export function NasReadings({
	sources,
	inspect,
	now: fixedNow,
}: {
	sources: Provider[];
	inspect: Inspect;
	/** Test hook: a fixed clock instead of Date.now(). */
	now?: number;
}) {
	const now = useNow(fixedNow);
	return (
		<div className="space-y-3">
			{sources.map((provider) => {
				const reading = provider.reading;
				if (!reading?.ok) return null;
				const freshness = nasFreshness(reading.items, now);
				const { disks, storage, collectors } = groupNasItems(reading.items);
				const freshNote = freshnessText(freshness);
				const headingId = `nas-${provider.id}`;
				const open = (item: ReadingItem) => {
					const cap = readingCapacity(item);
					const pct = item.progress ?? cap?.percent;
					const temp =
						item.labels?.type === "drive" ? diskTemperatureC(item) : undefined;
					const usage =
						cap && pct !== undefined
							? `${cap.text} (${pct}%)`
							: cap
								? cap.text
								: pct !== undefined
									? `${pct}%`
									: undefined;
					inspect(item.name, [
						["Source", provider.name],
						["Type", kindLabel(item)],
						["Status", item.status],
						["Temperature", temp !== undefined ? `${temp} °C` : undefined],
						["Details", item.detail],
						["Usage", usage],
						[
							"Exported",
							freshness.state === "missing"
								? "Not in export"
								: local(freshness.exported),
						],
						["Export freshness", freshNote],
						["Checked by Ancharr", local(reading.checkedAt)],
					]);
				};
				return (
					<section
						key={provider.id}
						aria-labelledby={headingId}
						data-nas-source={provider.id}
						className="space-y-3 border-t pt-3"
					>
						<header className="space-y-1">
							<h3 id={headingId} className="font-medium">
								{provider.name}
							</h3>
							<p className="hub-caption">
								{driverLabels[provider.driver]} export · Read only
							</p>
							<p
								data-nas-freshness={freshness.state}
								className={cn(
									"text-sm",
									freshness.state !== "fresh" && "text-(--ancharr-warning)",
								)}
							>
								{freshNote}
								{freshness.state !== "missing" && (
									<>
										{" · "}
										<time dateTime={freshness.exported}>
											{local(freshness.exported)}
										</time>
									</>
								)}
							</p>
							<p className="text-xs text-muted-foreground">
								Checked by Ancharr{" "}
								<time dateTime={reading.checkedAt}>
									{local(reading.checkedAt)}
								</time>
							</p>
						</header>
						{disks.length > 0 && (
							<ul
								className="flex flex-wrap gap-2"
								aria-label={`${provider.name} disks`}
							>
								{disks.map((item) => {
									const warn = needsAttention(item.status);
									const temp = diskTemperatureC(item);
									return (
										<li key={item.id}>
											<button
												type="button"
												data-nas-disk={item.name}
												aria-label={`Disk ${item.name}, ${item.status}${temp !== undefined ? `, ${temp} °C` : ""}`}
												className={cn(
													"flex h-full min-h-11 min-w-11 flex-col items-center justify-center gap-0.5 rounded-lg border bg-secondary px-3 py-2 text-sm hover:border-primary",
													warn && "border-(--ancharr-warning)",
												)}
												onClick={() => open(item)}
											>
												<span
													title={item.name}
													className="max-w-36 truncate font-medium"
												>
													{item.name}
												</span>
												{temp !== undefined && (
													<span className="text-xs font-medium text-foreground">
														{temp} °C
													</span>
												)}
												<span
													className={cn(
														"max-w-36 text-xs wrap-anywhere",
														warn
															? "text-(--ancharr-warning)"
															: "text-muted-foreground",
													)}
												>
													{item.status}
												</span>
											</button>
										</li>
									);
								})}
							</ul>
						)}
						{storage.length > 0 && (
							<div className="divide-y">
								{storage.map((item) => {
									const warn = needsAttention(item.status);
									const cap = readingCapacity(item);
									const pct = item.progress ?? cap?.percent;
									return (
										<button
											key={item.id}
											type="button"
											data-nas-storage={item.name}
											className="hub-row w-full py-3"
											onClick={() => open(item)}
										>
											<span className="min-w-0 grow">
												<strong className="block">{item.name}</strong>
												<span className="hub-caption block">
													{kindLabel(item)} ·{" "}
													<span
														className={cn(
															warn && "font-medium text-(--ancharr-warning)",
														)}
													>
														{warn && (
															<TriangleAlert
																className="mr-1 inline size-3.5 align-[-2px]"
																aria-hidden
															/>
														)}
														{item.status}
													</span>
													{item.detail ? ` · ${item.detail}` : ""}
												</span>
												{pct === undefined && !cap ? (
													<span className="mt-1 block text-xs text-muted-foreground">
														Usage not in export
													</span>
												) : (
													<span className="mt-2 block space-y-1.5 text-sm">
														{cap && (
															<span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 font-medium">
																<span className="wrap-anywhere">
																	{cap.text}
																</span>
																{pct !== undefined && (
																	<span
																		className={
																			warn
																				? "text-(--ancharr-warning)"
																				: "text-primary"
																		}
																	>
																		{pct}% used
																	</span>
																)}
															</span>
														)}
														{pct !== undefined && (
															<span className="flex items-center gap-3">
																<Meter
																	percent={Math.min(100, Math.max(0, pct))}
																	color={
																		warn
																			? "var(--ancharr-warning)"
																			: "var(--primary)"
																	}
																/>
																{!cap && (
																	<span className="shrink-0">{pct}% used</span>
																)}
															</span>
														)}
													</span>
												)}
											</span>
											<ChevronRight
												className="size-4 shrink-0 text-muted-foreground"
												aria-hidden
											/>
										</button>
									);
								})}
							</div>
						)}
						{collectors.length > 0 && (
							<ul className="space-y-1 text-sm text-(--ancharr-warning)">
								{collectors.map((item) => (
									<li key={item.id} data-nas-collector={item.name}>
										<button
											type="button"
											className="min-h-11 text-left wrap-anywhere"
											onClick={() => open(item)}
										>
											<TriangleAlert
												className="mr-1 inline size-3.5 align-[-2px]"
												aria-hidden
											/>
											{item.name} · {item.status}
											{item.detail ? ` · ${item.detail}` : ""}
										</button>
									</li>
								))}
							</ul>
						)}
						{!disks.length && !storage.length && !collectors.length && (
							<p className="hub-caption">
								This export lists no disks, pools or volumes.
							</p>
						)}
					</section>
				);
			})}
		</div>
	);
}
