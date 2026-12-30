import {
	AlertTriangle,
	Box,
	CheckCircle2,
	Eye,
	EyeOff,
	Globe,
	Lightbulb,
	MonitorPlay,
	Plus,
	RefreshCw,
	RotateCcw,
	Search,
	Server,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import { driverLabels, type Provider } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import type { HubHost, HubService } from "./hub-data";
import type { Inspect } from "./hub-panels";
import {
	buildSourceSuggestions,
	filterSourceSuggestions,
	formatCheckedAt,
	type SourceSuggestion,
	type SuggestionDomain,
	type SuggestionViewFilter,
	suggestionDomainLabels,
	suggestionFields,
} from "./source-suggestions-model";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/** Default bounded batch size for rendering suggestion cards. */
export const SUGGESTIONS_PAGE_SIZE = 25;

/** Public props contract for the lazy-loaded admin `SourceSuggestions` panel. */
export interface SourceSuggestionsProps {
	/** Signed-in user ID used to isolate local dismissal storage per browser user. */
	userId?: string;
	providers: Provider[];
	inventory: KnowledgeArchive["inventory"];
	sample?: boolean;
	/** Fail-closed: defaults to `false`; callers must pass explicit admin authorization. */
	isAdmin?: boolean;
	busy?: boolean;
	failed?: boolean;
	notice?: string;
	/** Injectable clock for deterministic staleness checks in tests. */
	now?: number;
	/** Optional initial dismissed keys for deterministic testing. */
	initialDismissedKeys?: readonly string[];
	/** Maximum cards rendered per page before expanding via Show more. */
	pageSize?: number;
	onInspect: Inspect;
	onInspectHost?: (host: HubHost) => void;
	onInspectService?: (service: HubService) => void;
	onReviewDevice?: (suggestion: SourceSuggestion) => void;
	onReviewService?: (suggestion: SourceSuggestion) => void;
	onRefreshProvider?: (providerId: string) => void;
	onReloadConnections?: () => void;
}

const domainOrder: readonly SuggestionDomain[] = [
	"network",
	"media",
	"compute",
	"smart-home",
];

function storageKey(userId?: string): string | undefined {
	return userId ? `ancharr:dismissed-suggestions:${userId}` : undefined;
}

function readDismissedKeys(userId?: string): string[] {
	const key = storageKey(userId);
	if (!key || typeof window === "undefined") return [];
	try {
		const raw = window.localStorage.getItem(key);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter(
					(entry): entry is string =>
						typeof entry === "string" && /^[0-9a-f]{16}$/.test(entry),
				)
			: [];
	} catch {
		return [];
	}
}

function writeDismissedKeys(userId: string | undefined, keys: string[]) {
	const key = storageKey(userId);
	if (!key || typeof window === "undefined") return;
	try {
		if (keys.length === 0) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, JSON.stringify(keys));
	} catch {
		// Ignore browser storage quota or private-mode restrictions; state stays in memory.
	}
}

function DomainIcon({ domain }: { domain: SuggestionDomain }) {
	const Icon =
		domain === "network"
			? Globe
			: domain === "media"
				? MonitorPlay
				: domain === "compute"
					? Box
					: Lightbulb;
	return (
		<span className="hub-icon bg-accent text-primary">
			<Icon aria-hidden />
		</span>
	);
}

/**
 * Reviewable device and service suggestions from authorized saved provider readings.
 * Fail-closed when `isAdmin` is omitted/false or in sample mode; never probes or auto-saves.
 */
export function SourceSuggestions({
	userId,
	providers,
	inventory,
	sample = false,
	isAdmin = false,
	busy = false,
	failed = false,
	notice = "",
	now,
	initialDismissedKeys,
	pageSize = SUGGESTIONS_PAGE_SIZE,
	onInspect,
	onInspectHost,
	onInspectService,
	onReviewDevice,
	onReviewService,
	onRefreshProvider,
	onReloadConnections,
}: SourceSuggestionsProps) {
	const [domain, setDomain] = useState<"all" | SuggestionDomain>("all");
	const [view, setView] = useState<SuggestionViewFilter>("active");
	const [query, setQuery] = useState("");
	const [statusMessage, setStatusMessage] = useState("");
	const [renderLimit, setRenderLimit] = useState(pageSize);
	const [dismissedList, setDismissedList] = useState<string[]>(() =>
		initialDismissedKeys
			? [...initialDismissedKeys]
			: readDismissedKeys(userId),
	);
	const searchId = useId();
	const searchHintId = useId();

	// Anchor fallback clock to providers updates so typing or filtering never invalidates the report.
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh fallback timestamp only when providers change.
	const effectiveNow = useMemo(() => now ?? Date.now(), [now, providers]);

	const report = useMemo(
		() =>
			failed
				? {
						suggestions: [],
						sources: [],
						counts: {
							total: 0,
							duplicates: 0,
							uncertain: 0,
							stale: 0,
							byDomain: {
								network: 0,
								media: 0,
								compute: 0,
								"smart-home": 0,
							},
						},
					}
				: buildSourceSuggestions(providers, inventory, effectiveNow),
		[failed, providers, inventory, effectiveNow],
	);

	const dismissedSet = useMemo(() => new Set(dismissedList), [dismissedList]);

	const activeSuggestions = useMemo(
		() =>
			report.suggestions.filter((item) => !dismissedSet.has(item.dismissKey)),
		[report.suggestions, dismissedSet],
	);
	const dismissedCount = report.suggestions.length - activeSuggestions.length;
	const activeDuplicatesCount = activeSuggestions.filter(
		(item) => item.inInventory || item.duplicateCount > 0,
	).length;
	const activeUncertainCount = activeSuggestions.filter(
		(item) => item.identity === "uncertain",
	).length;
	const activeStaleCount = activeSuggestions.filter(
		(item) => item.stale,
	).length;

	const visible = useMemo(
		() =>
			filterSourceSuggestions(report.suggestions, {
				domain,
				view,
				query,
				dismissedKeys: dismissedSet,
			}),
		[report.suggestions, domain, view, query, dismissedSet],
	);

	if (sample || !isAdmin) return null;

	const boundedVisible = visible.slice(0, Math.max(1, renderLimit));
	const remainingCount = visible.length - boundedVisible.length;

	const attentionSources = report.sources.filter(
		(source) =>
			source.state === "stale" ||
			source.state === "clock-skew" ||
			source.state === "failed" ||
			source.state === "pending" ||
			source.truncated,
	);

	function updateDomain(next: "all" | SuggestionDomain) {
		setDomain(next);
		setRenderLimit(pageSize);
	}

	function updateView(next: SuggestionViewFilter) {
		setView(next);
		setRenderLimit(pageSize);
	}

	function updateQuery(next: string) {
		setQuery(next);
		setRenderLimit(pageSize);
	}

	function dismiss(item: SourceSuggestion) {
		const next = dismissedList.includes(item.dismissKey)
			? dismissedList
			: [...dismissedList, item.dismissKey];
		setDismissedList(next);
		writeDismissedKeys(userId, next);
		setStatusMessage(
			`Dismissed ${item.title} from ${item.sourceName}. You can restore it from Dismissed.`,
		);
	}

	function restore(item: SourceSuggestion) {
		const next = dismissedList.filter((key) => key !== item.dismissKey);
		setDismissedList(next);
		writeDismissedKeys(userId, next);
		setStatusMessage(`Restored ${item.title} from ${item.sourceName}.`);
	}

	function restoreAll() {
		setDismissedList([]);
		writeDismissedKeys(userId, []);
		setStatusMessage("Restored all dismissed suggestions.");
		if (view === "dismissed") updateView("active");
	}

	const viewTabs: [SuggestionViewFilter, string, number][] = [
		["active", "Active", activeSuggestions.length],
		["duplicates", "Matches & duplicates", activeDuplicatesCount],
		["uncertain", "Uncertain identity", activeUncertainCount],
		["stale", "Stale", activeStaleCount],
		["dismissed", "Dismissed", dismissedCount],
	];

	return (
		<section
			id="source-suggestions"
			aria-labelledby="source-suggestions-title"
			className="hub-card space-y-4"
			data-source-suggestions
		>
			<header className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0 space-y-1">
					<h2 id="source-suggestions-title" className="hub-heading">
						Suggestions from connected sources
					</h2>
					<p className="hub-caption">
						Derived from saved provider readings only · No network scan or
						auto-save · Every change stays in Add Device or Add Service until
						you approve it.
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<span className="hub-status" data-suggestion-summary>
						{activeSuggestions.length}{" "}
						{activeSuggestions.length === 1 ? "candidate" : "candidates"}
					</span>
					{dismissedCount > 0 && view === "dismissed" && (
						<Button
							type="button"
							variant="outline"
							className="h-11"
							onClick={restoreAll}
						>
							<RotateCcw aria-hidden />
							Restore all
						</Button>
					)}
				</div>
			</header>

			<output
				aria-live="polite"
				className="block text-sm text-(--ancharr-secondary) empty:hidden"
				data-suggestion-status
			>
				{statusMessage}
			</output>

			{failed ? (
				<div
					className="space-y-3 rounded-xl border border-(--ancharr-warning)/40 bg-(--ancharr-warning)/10 p-4"
					role="alert"
					data-suggestions-unavailable
				>
					<div className="flex items-start gap-2">
						<AlertTriangle
							aria-hidden
							className="mt-0.5 size-5 shrink-0 text-(--ancharr-warning)"
						/>
						<div className="space-y-1">
							<h3 className="font-medium">Suggestions unavailable</h3>
							<p className="hub-caption">
								{notice ||
									"Saved connections could not be loaded, so no provider readings are available for review."}
							</p>
						</div>
					</div>
					{onReloadConnections && (
						<Button
							type="button"
							variant="outline"
							className="h-11"
							disabled={busy}
							onClick={onReloadConnections}
						>
							<RefreshCw aria-hidden />
							Reload connections
						</Button>
					)}
				</div>
			) : busy && providers.length === 0 ? (
				<p className="hub-caption" aria-busy="true">
					Loading saved provider readings…
				</p>
			) : providers.length === 0 ? (
				<p className="hub-caption" data-suggestions-empty>
					No connected sources yet. Pair a read-only provider above and select
					Check to review attributed device and service suggestions here.
				</p>
			) : (
				<>
					{report.sources.length > 0 && (
						<details
							className="rounded-xl border px-4 py-3"
							open={attentionSources.length > 0}
							data-source-coverage
						>
							<summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center justify-between gap-x-2 text-sm font-medium">
								<span>
									Source readings ({report.sources.length})
									{attentionSources.length > 0
										? ` · ${attentionSources.length} need attention`
										: " · All fresh"}
								</span>
								<span className="hub-caption">
									{attentionSources.length > 0
										? "Stale, unclear, failed, or unchecked sources never prefill saves"
										: "Show sources"}
								</span>
							</summary>
							<ul className="mt-2 divide-y">
								{report.sources.map((source) => (
									<li
										key={source.providerId}
										data-source-status={source.providerId}
										className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
									>
										<div className="min-w-0 flex-1 space-y-0.5">
											<div className="flex flex-wrap items-center gap-2">
												<strong className="text-sm font-medium">
													{source.name}
												</strong>
												<span className="hub-caption">
													{driverLabels[source.driver]} ·{" "}
													{suggestionDomainLabels[source.domain]}
												</span>
												<span
													className={
														source.state === "ready" ||
														source.state === "no-candidates"
															? "hub-status"
															: "hub-status warn"
													}
												>
													{source.state === "ready"
														? `${source.candidateCount} ${source.candidateCount === 1 ? "candidate" : "candidates"}`
														: source.state === "no-candidates"
															? "0 candidates"
															: source.state === "clock-skew"
																? "Check time is unclear"
																: source.state === "stale"
																	? "Stale"
																	: source.state === "failed"
																		? "Unavailable · Check failed"
																		: "Not checked"}
												</span>
											</div>
											<p className="hub-caption">
												{source.checkedAt ? (
													<>
														Last seen{" "}
														<time dateTime={source.checkedAt}>
															{formatCheckedAt(source.checkedAt)}
														</time>
														{source.trigger && ` · ${source.trigger}`}
													</>
												) : (
													"Never checked"
												)}
												{source.note ? ` · ${source.note}` : ""}
											</p>
										</div>
										{onRefreshProvider &&
											(source.state === "stale" ||
												source.state === "clock-skew" ||
												source.state === "failed" ||
												source.state === "pending") && (
												<Button
													type="button"
													variant="outline"
													className="h-11"
													disabled={busy}
													aria-label={`${source.state === "pending" ? "Check" : source.state === "failed" ? "Retry" : "Refresh"} ${source.name}`}
													onClick={() => onRefreshProvider(source.providerId)}
												>
													<RefreshCw aria-hidden />
													{source.state === "pending"
														? "Check source"
														: source.state === "failed"
															? "Retry check"
															: "Refresh source"}
												</Button>
											)}
									</li>
								))}
							</ul>
						</details>
					)}

					{report.suggestions.length > 0 && (
						<div className="space-y-3">
							<div className="flex flex-wrap items-center gap-2">
								<label
									htmlFor={searchId}
									className="relative block min-w-0 flex-1 basis-60"
								>
									<span className="sr-only">Filter source suggestions</span>
									<span id={searchHintId} className="sr-only">
										Matches name, source, domain, address, container, or
										existing inventory match
									</span>
									<Search
										aria-hidden
										className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground"
									/>
									<Input
										id={searchId}
										type="search"
										value={query}
										onChange={(event) => updateQuery(event.target.value)}
										placeholder="Filter suggestions by name, source, or address"
										aria-describedby={searchHintId}
										autoComplete="off"
										className="h-11 pl-9"
									/>
								</label>
								{query && (
									<Button
										type="button"
										variant="outline"
										className="h-11"
										onClick={() => updateQuery("")}
									>
										Clear filter
									</Button>
								)}
							</div>

							<div className="flex flex-wrap items-center justify-between gap-2">
								<fieldset className="flex flex-wrap gap-1">
									<legend className="sr-only">Filter by domain</legend>
									<button
										type="button"
										aria-pressed={domain === "all"}
										data-domain-filter="all"
										className="min-h-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
										onClick={() => updateDomain("all")}
									>
										All domains ({report.counts.total})
									</button>
									{domainOrder.map((key) => (
										<button
											key={key}
											type="button"
											aria-pressed={domain === key}
											data-domain-filter={key}
											className="min-h-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
											onClick={() => updateDomain(key)}
										>
											{suggestionDomainLabels[key]} (
											{report.counts.byDomain[key]})
										</button>
									))}
								</fieldset>
							</div>

							<fieldset className="flex flex-wrap gap-1">
								<legend className="sr-only">Filter by review state</legend>
								{viewTabs.map(([key, label, count]) => (
									<button
										key={key}
										type="button"
										aria-pressed={view === key}
										data-view-filter={key}
										className="min-h-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
										onClick={() => updateView(key)}
									>
										{label} ({count})
									</button>
								))}
							</fieldset>
						</div>
					)}

					{report.suggestions.length === 0 ? (
						<p className="hub-caption" data-suggestions-none>
							No device or service candidates were found in the latest confirmed
							checks. Run Check on a paired source above to generate reviewable
							suggestions.
						</p>
					) : boundedVisible.length === 0 ? (
						<p className="hub-caption" data-suggestions-filtered-empty>
							{view === "dismissed"
								? "No dismissed suggestions match this filter."
								: "No suggestions match the current filter."}
						</p>
					) : (
						<>
							<ul className="space-y-3" data-suggestion-list>
								{boundedVisible.map((item) => {
									const isDismissed = dismissedSet.has(item.dismissKey);
									const canReviewDevice =
										!item.stale &&
										!isDismissed &&
										item.kind === "device" &&
										Boolean(onReviewDevice && item.deviceDraft);
									const canReviewService =
										!item.stale &&
										!isDismissed &&
										item.kind === "service" &&
										Boolean(
											onReviewService &&
												(item.dockerSuggestion || item.serviceDraft),
										);
									const hiddenDuplicates =
										item.duplicateCount - item.duplicates.length;
									return (
										<li key={item.id} data-suggestion-item={item.id}>
											<article className="space-y-3 rounded-xl border bg-background/40 p-4">
												<header className="flex flex-wrap items-start justify-between gap-3">
													<div className="flex min-w-0 items-start gap-3">
														<DomainIcon domain={item.domain} />
														<div className="min-w-0 space-y-1">
															<h3 className="font-medium break-words [overflow-wrap:anywhere]">
																{item.title}
															</h3>
															<p className="hub-caption break-words [overflow-wrap:anywhere]">
																{item.kind === "device" ? "Device" : "Service"}{" "}
																candidate ·{" "}
																{suggestionDomainLabels[item.domain]} · Source:{" "}
																<strong>{item.sourceName}</strong> (
																{driverLabels[item.driver]})
															</p>
															<p className="hub-caption">
																Last seen{" "}
																<time dateTime={item.checkedAt}>
																	{formatCheckedAt(item.checkedAt)}
																</time>
																{item.trigger && ` · ${item.trigger} check`}
															</p>
														</div>
													</div>
													<div className="flex flex-wrap items-center gap-1.5">
														{item.stale && (
															<span className="hub-status warn">
																{item.freshness === "clock-skew"
																	? "Check time is unclear"
																	: "Stale"}
															</span>
														)}
														{item.inInventory && (
															<span className="hub-status">
																<CheckCircle2
																	aria-hidden
																	className="size-3.5"
																/>
																Matches inventory
															</span>
														)}
														{item.duplicateCount > 0 && (
															<span className="hub-status warn">
																Duplicate across {item.duplicateCount + 1}{" "}
																sources
															</span>
														)}
														{item.identity === "uncertain" && (
															<span className="hub-status warn">
																Uncertain identity
															</span>
														)}
													</div>
												</header>

												<p className="text-sm text-(--ancharr-secondary) break-words [overflow-wrap:anywhere]">
													{item.summary}
												</p>

												{(item.matchedHosts.length > 0 ||
													item.matchedServices.length > 0) && (
													<div className="space-y-1 rounded-lg border px-3 py-2 text-sm">
														<p className="hub-caption font-medium">
															Recorded inventory matches
														</p>
														{item.matchedHosts.map((match) => (
															<div
																key={match.record.id}
																className="flex flex-wrap items-center justify-between gap-2"
															>
																<span className="min-w-0 break-words">
																	<Server
																		aria-hidden
																		className="mr-1.5 inline size-4 text-primary"
																	/>
																	{match.record.name} ({match.record.ip}) ·{" "}
																	<span className="hub-caption">
																		{match.reason}
																	</span>
																</span>
																{onInspectHost && (
																	<button
																		type="button"
																		className="hub-link"
																		aria-label={`View recorded device ${match.record.name}`}
																		onClick={() => onInspectHost(match.record)}
																	>
																		View device
																	</button>
																)}
															</div>
														))}
														{item.matchedServices.map((match) => (
															<div
																key={match.record.id}
																className="flex flex-wrap items-center justify-between gap-2"
															>
																<span className="min-w-0 break-words">
																	<Box
																		aria-hidden
																		className="mr-1.5 inline size-4 text-primary"
																	/>
																	{match.record.name} ({match.record.ip}:
																	{match.record.port}) ·{" "}
																	<span className="hub-caption">
																		{match.reason}
																	</span>
																</span>
																{onInspectService && (
																	<button
																		type="button"
																		className="hub-link"
																		aria-label={`Inspect recorded service ${match.record.name}`}
																		onClick={() =>
																			onInspectService(match.record)
																		}
																	>
																		Inspect service
																	</button>
																)}
															</div>
														))}
													</div>
												)}

												{item.duplicates.length > 0 && (
													<p className="hub-caption">
														Also seen in:{" "}
														{item.duplicates
															.map(
																(dup) =>
																	`${dup.sourceName} (${dup.title} · ${dup.reason})`,
															)
															.join("; ")}
														{hiddenDuplicates > 0 &&
															`; +${hiddenDuplicates} more`}
													</p>
												)}

												{item.uncertaintyReasons.length > 0 && (
													<ul className="space-y-1 text-sm text-(--ancharr-warning)">
														{item.uncertaintyReasons.map((reason) => (
															<li
																key={reason}
																className="flex items-start gap-2"
															>
																<AlertTriangle
																	aria-hidden
																	className="mt-0.5 size-4 shrink-0"
																/>
																<span>{reason}</span>
															</li>
														))}
													</ul>
												)}

												<div className="flex flex-wrap items-center gap-2 pt-1">
													{canReviewDevice && (
														<Button
															type="button"
															className="h-11"
															data-suggestion-review={item.id}
															aria-label={`Review ${item.title} in Add Device`}
															onClick={() => onReviewDevice?.(item)}
														>
															<Plus aria-hidden />
															Review in Add Device
														</Button>
													)}
													{canReviewService && (
														<Button
															type="button"
															className="h-11"
															data-suggestion-review={item.id}
															aria-label={`Review ${item.title} in Add Service`}
															onClick={() => onReviewService?.(item)}
														>
															<Plus aria-hidden />
															{item.dockerSuggestion
																? "Link in Add Service"
																: "Review in Add Service"}
														</Button>
													)}
													{item.stale && !isDismissed && onRefreshProvider && (
														<Button
															type="button"
															variant="outline"
															className="h-11"
															disabled={busy}
															data-suggestion-refresh={item.id}
															aria-label={`Refresh ${item.sourceName} before reviewing ${item.title}`}
															onClick={() => onRefreshProvider(item.providerId)}
														>
															<RefreshCw aria-hidden />
															Refresh source to review
														</Button>
													)}
													<Button
														type="button"
														variant="outline"
														className="h-11"
														data-suggestion-inspect={item.id}
														aria-label={`Inspect evidence for ${item.title} from ${item.sourceName}`}
														onClick={() =>
															onInspect(item.title, suggestionFields(item))
														}
													>
														<Eye aria-hidden />
														Evidence
													</Button>
													{isDismissed ? (
														<Button
															type="button"
															variant="ghost"
															className="h-11"
															data-suggestion-restore={item.id}
															aria-label={`Restore ${item.title} from ${item.sourceName}`}
															onClick={() => restore(item)}
														>
															<RotateCcw aria-hidden />
															Restore
														</Button>
													) : (
														<Button
															type="button"
															variant="ghost"
															className="h-11"
															data-suggestion-dismiss={item.id}
															aria-label={`Dismiss ${item.title} from ${item.sourceName}`}
															onClick={() => dismiss(item)}
														>
															<EyeOff aria-hidden />
															Dismiss
														</Button>
													)}
												</div>
											</article>
										</li>
									);
								})}
							</ul>
							{remainingCount > 0 && (
								<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
									<p className="hub-caption" data-suggestions-truncated>
										Showing {boundedVisible.length} of {visible.length} matching
										suggestions.
									</p>
									<Button
										type="button"
										variant="outline"
										className="h-11"
										data-suggestions-more
										onClick={() =>
											setRenderLimit((current) => current + pageSize)
										}
									>
										Show more ({remainingCount} remaining)
									</Button>
								</div>
							)}
						</>
					)}
				</>
			)}
		</section>
	);
}
