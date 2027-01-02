import {
	createColumnHelper,
	rowSortingFeature,
	type SortingState,
	tableFeatures,
	useTable,
} from "@tanstack/react-table";
import {
	ArrowUpDown,
	Box,
	ChevronRight,
	Info,
	Link as LinkIcon,
	ScrollText,
	Search,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { Provider } from "#/lib/adapters/providers";
import { searchLimits } from "#/lib/inventory-search";
import {
	type ContainerFilter,
	type ContainerLogTarget,
	type ContainerRow,
	containerGroups,
	containerInventory,
	containerSearch,
	dockerHostVitals,
	portSummary,
	type ServiceSuggestion,
} from "./container-inventory-model";
import type { HubService } from "./hub-data";
import {
	type DesktopPage,
	PAGE_LABELS,
	serviceNavigationPage,
} from "./hub-navigation";
import type { Fields, Inspect } from "./hub-panels";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const features = tableFeatures({ rowSortingFeature });
const column = createColumnHelper<typeof features, ContainerRow>();
const sortFields = [
	"name",
	"state",
	"health",
	"cpu",
	"memory",
	"port",
	"source",
	"service",
] as const;
// Each column is a field of the shared search contract, which also does the sorting.
const columns = column.columns(
	sortFields.map((id) =>
		column.accessor(
			(row) => {
				const value = containerSearch.fields[id].read(row);
				return Array.isArray(value) ? value[0] : value;
			},
			{ id, header: containerSearch.fields[id].label },
		),
	),
);

const filters: [ContainerFilter, string][] = [
	["all", "All"],
	["running", "Running"],
	["stopped", "Stopped"],
	["attention", "Needs attention"],
];

const cap = (value?: string) =>
	value ? value[0].toUpperCase() + value.slice(1) : undefined;
const stateText = (row: ContainerRow) => cap(row.state) ?? "Not reported";
const healthText = (row: ContainerRow) => cap(row.health) ?? "None reported";
const percentText = (value?: number) =>
	value === undefined ? "not read" : `${value.toFixed(1)}%`;
const bytesText = (value?: number) => {
	if (value === undefined) return "not read";
	if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
	if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
	return `${Math.round(value / 1024)} KB`;
};
const memoryText = (row: ContainerRow) =>
	row.memoryBytes === undefined
		? "not read"
		: `${bytesText(row.memoryBytes)}${row.memory === undefined ? "" : ` · ${percentText(row.memory)}`}`;
const checkedText = (iso?: string) =>
	iso ? new Date(iso).toLocaleString() : "";

function hubText(row: ContainerRow) {
	if (!row.candidates.length) return "Not recorded";
	return `Possible match · ${row.candidates.map((s) => s.name).join(", ")}`;
}

export function containerFields(row: ContainerRow): Fields {
	return [
		["Source", row.source],
		["Checked", `${checkedText(row.checkedAt)}${row.stale ? " · Stale" : ""}`],
		["Container state", stateText(row)],
		["Docker healthcheck", healthText(row)],
		["Compose stack", row.stack ?? "Not reported"],
		["CPU", percentText(row.cpu)],
		["Memory", memoryText(row)],
		["Application", "Not checked by Docker inventory"],
		["Docker status", row.detail],
		["Image", row.image],
		["Published TCP ports", portSummary(row.ports, row.portsKnown)],
		[
			"Hub service",
			row.candidates.length
				? `${hubText(row)} · Same container name only, not verified`
				: "Not recorded",
		],
		[
			"Name check",
			row.duplicate
				? "This name also appears in another Docker source"
				: undefined,
		],
	];
}

function containerDestination(row: ContainerRow): DesktopPage | undefined {
	if (!row.candidates.length) return undefined;
	const pages = new Set(
		row.candidates
			.map((candidate) => serviceNavigationPage(candidate))
			.filter((page): page is DesktopPage => page !== undefined),
	);
	return pages.size === 1 ? [...pages][0] : undefined;
}

/** Read-only Docker inventory from confirmed checks; Link only opens the Add Service form. */
export function ContainerInventory({
	model,
	services,
	inspect,
	manage,
	onOpenPage,
	onLink,
	onViewLogs,
	now = Date.now(),
}: {
	model: {
		sample: boolean;
		isAdmin: boolean;
		busy: boolean;
		failed: boolean;
		notice: string;
		providers: Provider[];
	};
	services: HubService[];
	inspect: Inspect;
	manage?: () => void;
	/** Navigate linked container rows to their workspace destination page. */
	onOpenPage?: (page: DesktopPage) => void;
	/** Admin outside the sample only. */
	onLink?: (suggestion: ServiceSuggestion) => void;
	/** Admin outside the sample only: opens bounded read-only logs for one container. */
	onViewLogs?: (target: ContainerLogTarget) => void;
	now?: number;
}) {
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<ContainerFilter>("all");
	const { sources, rows } = useMemo(
		() =>
			model.failed
				? { sources: [], rows: [] }
				: containerInventory(model.providers, services, now),
		[model.failed, model.providers, services, now],
	);
	const [sorting, setSorting] = useState<SortingState>([]);
	const groups = useMemo(
		() =>
			containerGroups(rows, {
				search: query,
				filters:
					filter === "all"
						? []
						: [{ field: "condition", op: "eq", value: filter }],
				sort: sorting[0] && {
					field: sorting[0].id,
					direction: sorting[0].desc ? "desc" : "asc",
				},
			}),
		[rows, filter, query, sorting],
	);
	const visible = useMemo(
		() => groups.flatMap((group) => group.rows),
		[groups],
	);
	const table = useTable({
		key: "containers",
		features,
		columns,
		data: visible,
		getRowId: (row) => row.key,
		// The shared contract orders the rows, so the page and the API agree.
		manualSorting: true,
		state: { sorting },
		onSortingChange: setSorting,
	});
	const hostMetrics = model.providers.flatMap((provider) => {
		const values = dockerHostVitals(provider);
		return values.length
			? [{ id: provider.id, name: provider.name, values }]
			: [];
	});
	if (model.sample) return null;
	const running = rows.filter((row) => row.state === "running").length;
	const truncated = sources.some((s) => s.truncated);
	const open = (row: ContainerRow) => {
		const destination = onOpenPage ? containerDestination(row) : undefined;
		if (destination && onOpenPage) {
			onOpenPage(destination);
			return;
		}
		inspect(row.name, containerFields(row));
	};
	const link = (row: ContainerRow, compact = false) => {
		// The name of a linked row opens the app's page, so its details get a control of their own.
		const actionClass = compact
			? "hub-link min-h-11 min-w-11 shrink-0 justify-center gap-1.5 rounded-md border px-3"
			: "hub-link shrink-0";
		const detailsButton =
			onOpenPage && containerDestination(row) ? (
				<button
					type="button"
					className={actionClass}
					data-container-inspect={row.key}
					aria-label={`Details of ${row.name}`}
					title={`Details of ${row.name}`}
					onClick={() => inspect(row.name, containerFields(row))}
				>
					{compact ? (
						<>
							<Info aria-hidden className="size-4" />
							<span>Details</span>
						</>
					) : (
						"Details"
					)}
				</button>
			) : null;
		const logsButton =
			model.isAdmin && !model.sample && onViewLogs && row.containerId ? (
				<button
					type="button"
					className={actionClass}
					data-container-logs={row.key}
					aria-label={`View logs for ${row.name}`}
					title={`View logs for ${row.name}`}
					onClick={() =>
						row.containerId &&
						onViewLogs({
							providerId: row.providerId,
							providerName: row.source,
							containerId: row.containerId,
							containerName: row.name,
						})
					}
				>
					{compact ? (
						<>
							<ScrollText aria-hidden className="size-4" />
							<span>View logs</span>
						</>
					) : (
						"View logs"
					)}
				</button>
			) : null;
		const hubCell =
			onLink && row.suggestion ? (
				<button
					type="button"
					className={actionClass}
					data-container-link={row.key}
					aria-label={`Link service for ${row.name}`}
					title={`Link service for ${row.name}`}
					onClick={() => row.suggestion && onLink(row.suggestion)}
				>
					{compact ? (
						<>
							<LinkIcon aria-hidden className="size-4" />
							<span>Link service</span>
						</>
					) : (
						"Link service"
					)}
				</button>
			) : compact ? null : (
				<span
					className={`${row.candidates.length ? "" : "hub-caption"} min-w-0 break-words [overflow-wrap:anywhere]`}
				>
					{hubText(row)}
					{row.stale &&
						!row.candidates.length &&
						onLink &&
						" · Check again to link"}
				</span>
			);
		if (!logsButton && !detailsButton) return hubCell;
		return (
			<div
				className={
					compact
						? "flex flex-wrap items-center gap-2"
						: "flex flex-wrap items-center gap-x-3 gap-y-1"
				}
			>
				{hubCell}
				{detailsButton}
				{logsButton}
			</div>
		);
	};

	return (
		<section
			id="docker-containers"
			aria-labelledby="docker-containers-title"
			className="hub-card space-y-3"
		>
			<header className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 id="docker-containers-title" className="hub-heading">
						Docker containers
					</h2>
					<p className="hub-caption" data-container-count>
						{truncated && "At least "}
						{rows.length} {rows.length === 1 ? "container" : "containers"} ·{" "}
						{running} running · Latest confirmed checks
						{truncated &&
							" · A source reported its 200-item limit, so more may exist"}
					</p>
				</div>
				{model.isAdmin && manage && (
					<button type="button" className="hub-link" onClick={manage}>
						Connections
					</button>
				)}
			</header>
			<p className="hub-caption" data-container-access>
				This page only reads from Docker · Inventory, details and logs
			</p>
			{!model.failed && hostMetrics.length > 0 && (
				<div className="grid gap-3 sm:grid-cols-2">
					{hostMetrics.map((host) => (
						<section
							key={host.id}
							className="rounded-md border p-3"
							data-docker-host-vitals={host.id}
						>
							<h3 className="font-medium">{host.name} · Docker host</h3>
							<dl className="mt-2 flex flex-wrap gap-x-8 gap-y-2">
								{host.values.map(([label, value]) => (
									<div key={label}>
										<dt className="hub-caption">{label}</dt>
										<dd className="text-xl font-semibold">{value}</dd>
									</div>
								))}
							</dl>
						</section>
					))}
				</div>
			)}
			{model.failed ? (
				<p className="hub-caption">{model.notice}</p>
			) : (
				<>
					<ul className="space-y-1 empty:hidden">
						{sources.map((source) => (
							<li
								key={source.id}
								data-container-source={source.id}
								className={
									source.state === "failed" || source.stale
										? "text-sm text-(--ancharr-warning)"
										: "hub-caption"
								}
							>
								{source.name} ·{" "}
								{source.state === "pending"
									? "Not checked yet"
									: source.state === "failed"
										? `Last check failed · ${checkedText(source.checkedAt)}`
										: `${source.stale ? "Stale · " : ""}${source.truncated ? "At least " : ""}${source.count} ${source.count === 1 ? "container" : "containers"} · Checked ${checkedText(source.checkedAt)}`}
							</li>
						))}
					</ul>
					{!sources.length && (
						<p className="hub-caption">
							{model.busy
								? "Loading connections…"
								: model.isAdmin
									? "Pair a Docker connector in Connections and select Check to see confirmed containers."
									: "No Docker connector configured yet."}
						</p>
					)}
					{rows.length > 0 && (
						<>
							<div className="flex flex-wrap items-center gap-2">
								<label
									htmlFor="container-filter"
									className="relative block min-w-0 flex-1 basis-60"
								>
									<span className="sr-only">Search containers</span>
									<span id="container-filter-hint" className="sr-only">
										Matches name, image, port or source
									</span>
									<Search
										aria-hidden
										className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground"
									/>
									<Input
										id="container-filter"
										type="search"
										value={query}
										onChange={(event) => setQuery(event.target.value)}
										maxLength={searchLimits.text}
										placeholder="Search containers"
										aria-describedby="container-filter-hint"
										autoComplete="off"
										className="h-11 pl-9"
									/>
								</label>
								<fieldset className="flex flex-wrap gap-1">
									<legend className="sr-only">Filter by state</legend>
									{filters.map(([value, label]) => (
										<button
											key={value}
											type="button"
											aria-pressed={filter === value}
											data-container-filter={value}
											className="min-h-11 min-w-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
											onClick={() => setFilter(value)}
										>
											{label}
										</button>
									))}
								</fieldset>
							</div>
							<div
								data-container-sort-controls
								className="flex flex-wrap items-end gap-2 @min-[960px]:hidden"
							>
								<label className="hub-caption flex min-w-0 flex-1 basis-40 flex-col gap-1">
									Sort by
									<select
										data-container-sort
										className="h-11 rounded-md border bg-card px-3 text-sm text-foreground"
										value={sorting[0]?.id ?? ""}
										onChange={(event) =>
											setSorting(
												event.target.value
													? [{ id: event.target.value, desc: false }]
													: [],
											)
										}
									>
										<option value="">Default order</option>
										{sortFields.map((id) => (
											<option value={id} key={id}>
												{containerSearch.fields[id].label}
											</option>
										))}
									</select>
								</label>
								{sorting[0] && (
									<Button
										type="button"
										variant="outline"
										className="h-11"
										aria-pressed={sorting[0].desc}
										data-container-reverse
										onClick={() =>
											setSorting([
												{ id: sorting[0].id, desc: !sorting[0].desc },
											])
										}
									>
										<ArrowUpDown aria-hidden /> Reverse order
									</Button>
								)}
							</div>
							<div className="hidden overflow-x-auto rounded-md border @min-[960px]:block">
								<table
									data-container-table
									className="w-full table-fixed text-left text-sm"
								>
									<colgroup>
										<col className="w-[14%]" />
										<col className="w-[8%]" />
										<col className="w-[12%]" />
										<col className="w-[7%]" />
										<col className="w-[11%]" />
										<col className="w-[16%]" />
										<col className="w-[11%]" />
										<col className="w-[21%]" />
									</colgroup>
									<thead>
										{table.getHeaderGroups().map((group) => (
											<tr className="h-[47px] border-b" key={group.id}>
												{group.headers.map((header) => {
													const sorted = header.column.getIsSorted();
													return (
														<th
															key={header.id}
															aria-sort={
																sorted === "asc"
																	? "ascending"
																	: sorted === "desc"
																		? "descending"
																		: "none"
															}
														>
															<button
																type="button"
																className="flex min-h-11 w-full items-center gap-1 break-words px-2 text-left text-xs font-medium hover:text-primary"
																onClick={header.column.getToggleSortingHandler()}
															>
																<span className="min-w-0 break-words">
																	<table.FlexRender header={header} />
																</span>
																<ArrowUpDown
																	aria-hidden
																	className="size-3.5 shrink-0"
																/>
															</button>
														</th>
													);
												})}
											</tr>
										))}
									</thead>
									{groups.map((group) => (
										<tbody key={group.key} data-container-stack={group.name}>
											<tr>
												<th
													colSpan={8}
													scope="colgroup"
													className="bg-secondary/40 px-2 py-3"
												>
													<div className="flex flex-wrap items-center gap-2">
														<span>{group.name}</span>
														<span className="hub-caption">
															{group.rows.length}{" "}
															{group.rows.length === 1
																? "container"
																: "containers"}
														</span>
													</div>
												</th>
											</tr>
											{group.rows.map((row) => {
												const destination = onOpenPage
													? containerDestination(row)
													: undefined;
												return (
													<tr
														key={row.key}
														data-container-row={row.key}
														className="h-[66px] border-b last:border-0"
													>
														<td className="px-2 py-2">
															<button
																type="button"
																data-container-inspect={
																	destination ? undefined : row.key
																}
																data-container-destination={destination}
																aria-label={
																	destination
																		? `${row.name} — Open ${PAGE_LABELS[destination]}`
																		: undefined
																}
																className="flex min-h-11 w-full items-center gap-2 text-left font-medium hover:text-primary"
																onClick={() => open(row)}
															>
																<Box
																	aria-hidden
																	className="size-[38px] shrink-0 rounded-[11px] bg-secondary p-2 text-primary xl:size-[34px]"
																/>
																<span className="min-w-0">
																	<span className="block break-words [overflow-wrap:anywhere]">
																		{row.name}
																	</span>
																</span>
															</button>
														</td>
														<td className="min-w-0 px-2 py-2 break-words [overflow-wrap:anywhere]">
															{stateText(row)}
														</td>
														<td className="min-w-0 px-2 py-2 break-words [overflow-wrap:anywhere]">
															{healthText(row)}
														</td>
														<td className="min-w-0 px-2 py-2 break-words [overflow-wrap:anywhere]">
															{percentText(row.cpu)}
														</td>
														<td className="min-w-0 px-2 py-2 break-words [overflow-wrap:anywhere]">
															{memoryText(row)}
														</td>
														<td className="min-w-0 px-2 py-2 break-words [overflow-wrap:anywhere]">
															{portSummary(row.ports, row.portsKnown)}
														</td>
														<td className="min-w-0 px-2 py-2 break-words [overflow-wrap:anywhere]">
															{row.source}
															{row.stale && (
																<span className="block text-(--ancharr-warning)">
																	Stale
																</span>
															)}
														</td>
														<td className="px-2 py-2">{link(row)}</td>
													</tr>
												);
											})}
										</tbody>
									))}
								</table>
							</div>
							<ul data-container-list className="space-y-4 @min-[960px]:hidden">
								{groups.map((group) => (
									<li key={group.key} data-container-stack={group.name}>
										<header className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
											<h3 className="font-semibold">{group.name}</h3>
											<span className="hub-caption">
												{group.rows.length}{" "}
												{group.rows.length === 1 ? "container" : "containers"}
											</span>
										</header>
										<ul className="divide-y rounded-md border">
											{group.rows.map((row) => {
												const destination = onOpenPage
													? containerDestination(row)
													: undefined;
												return (
													<li
														key={row.key}
														data-container-row={row.key}
														className="space-y-2 p-3"
													>
														<div className="flex min-h-[66px] flex-wrap items-center">
															<button
																type="button"
																data-container-inspect={
																	destination ? undefined : row.key
																}
																data-container-destination={destination}
																aria-label={
																	destination
																		? `${row.name} — Open ${PAGE_LABELS[destination]}`
																		: undefined
																}
																className="flex min-h-11 w-full min-w-0 items-center gap-2 self-stretch py-2 text-left font-medium hover:text-primary"
																onClick={() => open(row)}
															>
																<Box
																	aria-hidden
																	className="size-[38px] shrink-0 rounded-[11px] bg-secondary p-2 text-primary xl:size-[34px]"
																/>
																<span className="relative min-w-0 flex-1 pr-6 break-words [overflow-wrap:anywhere]">
																	<span className="block">{row.name}</span>
																	<span className="hub-caption block font-normal">
																		{row.ports.length
																			? `${row.ports.length === 1 ? "Port" : "Ports"} `
																			: ""}
																		{portSummary(row.ports, row.portsKnown)} ·{" "}
																		{stateText(row)}
																		{healthText(row) &&
																			` · Healthcheck ${healthText(row)}`}
																		{row.stale && " · Stale"}
																		{` · CPU ${percentText(row.cpu)} · Memory ${memoryText(row)} · Source ${row.source} · ${hubText(row)}`}
																		{onLink &&
																			row.suggestion &&
																			" · Ready to link"}
																		{row.stale &&
																			!row.candidates.length &&
																			onLink &&
																			" · Check again to link"}
																		<ChevronRight
																			aria-hidden
																			className="absolute top-1/2 right-0 size-5 -translate-y-1/2 text-muted-foreground"
																		/>
																	</span>
																</span>
															</button>
															{((onLink && row.suggestion) ||
																(onOpenPage && destination) ||
																(model.isAdmin &&
																	!model.sample &&
																	onViewLogs &&
																	row.containerId)) && (
																<div className="w-full text-sm">
																	{link(row, true)}
																</div>
															)}
														</div>
													</li>
												);
											})}
										</ul>
									</li>
								))}
							</ul>
							{!visible.length && (
								<p className="hub-caption">No containers match this filter.</p>
							)}
						</>
					)}
					{sources.length > 0 && !rows.length && (
						<p className="hub-caption">
							No containers in the latest confirmed checks.
						</p>
					)}
				</>
			)}
		</section>
	);
}
