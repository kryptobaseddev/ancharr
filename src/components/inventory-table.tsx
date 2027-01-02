import { useDebouncedValue } from "@tanstack/react-pacer";
import {
	columnSizingFeature,
	createColumnHelper,
	rowSortingFeature,
	type SortingState,
	tableFeatures,
	useTable,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowUpDown, ChevronRight, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type HomeKind, homeKinds } from "#/lib/discovery/self-description";
import {
	type InventoryRow,
	inventoryRows,
	inventorySearch,
	searchLimits,
	searchRows,
} from "#/lib/inventory-search";
import { useMediaQuery, useNarrowerThan } from "#/lib/media-query";
import type { HubHost, HubService } from "./hub-data";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Row = InventoryRow<HubHost, HubService>;

const features = tableFeatures({ columnSizingFeature, rowSortingFeature });
const column = createColumnHelper<typeof features, Row>();
const sortFields = ["name", "type", "address", "detail", "status"] as const;
// Each column is a field of the shared search contract, which also does the sorting.
const columns = column.columns([
	column.accessor("name", { header: "Name", size: 220 }),
	column.accessor("type", {
		header: "Type",
		size: 150,
		cell: ({ row }) =>
			`${row.original.type} · ${row.original.category ?? "Other"}`,
	}),
	column.accessor("address", { header: "Address", size: 190 }),
	column.accessor("detail", { header: "Details", size: 260 }),
	column.accessor("status", { header: "Status", size: 130 }),
]);

const types = [
	["all", "All"],
	["Device", "Devices"],
	["Service", "Services"],
] as const;
/** Cards shown before Show more; the desktop table scrolls through every row instead. */
const cardPage = 25;

export function InventoryTable({
	hosts,
	services,
	selectDevice,
	selectService,
	onRoleChange,
	onUndoRole,
	undoRoleIds,
}: {
	hosts: HubHost[];
	services: HubService[];
	selectDevice: (host: HubHost) => void;
	selectService: (service: HubService) => void;
	onRoleChange?: (host: HubHost, role: string) => void;
	onUndoRole?: (host: HubHost) => void;
	undoRoleIds?: ReadonlySet<string>;
}) {
	const [filterInput, setFilterInput] = useState("");
	const [search] = useDebouncedValue(filterInput, { wait: 200 });
	const [type, setType] = useState<(typeof types)[number][0]>("all");
	const [category, setCategory] = useState("");
	const [role, setRole] = useState("");
	const [sorting, setSorting] = useState<SortingState>([]);
	const [cards, setCards] = useState(cardPage);
	// Phones and tablets get cards: five columns need the width of a desktop.
	const small = useMediaQuery("(max-width: 1023.98px)");
	const card = useRef<HTMLElement>(null);
	// So does a desktop whose page is narrow, as beside an open Ask.
	const compact = useNarrowerThan(card, 740) || small;
	const scroll = useRef<HTMLDivElement>(null);
	const all = useMemo(() => inventoryRows(hosts, services), [hosts, services]);
	const categories = useMemo(
		() =>
			[
				...new Set(
					all
						.map((row) => row.category)
						.filter((value): value is string => Boolean(value)),
				),
			].sort(),
		[all],
	);
	const roles = useMemo(
		() =>
			[
				...new Set(
					hosts
						.map((host) => host.role)
						.filter((value): value is string => Boolean(value)),
				),
			].sort(),
		[hosts],
	);
	// A choice whose last record changed kind is no longer offered, so it must not filter unseen.
	useEffect(() => {
		if (category && !categories.includes(category)) setCategory("");
		if (role && !roles.includes(role)) setRole("");
	}, [category, categories, role, roles]);
	const found = useMemo(
		() =>
			searchRows(inventorySearch, all, {
				search,
				filters: [
					...(type === "all"
						? []
						: [{ field: "type", op: "eq" as const, value: type }]),
					...(category
						? [{ field: "category", op: "eq" as const, value: category }]
						: []),
					...(role ? [{ field: "role", op: "eq" as const, value: role }] : []),
				],
				sort: sorting[0] && {
					field: sorting[0].id,
					direction: sorting[0].desc ? "desc" : "asc",
				},
			}),
		[all, search, type, category, role, sorting],
	);
	const data = useMemo(
		() => (compact ? found.rows.slice(0, cards) : found.rows),
		[compact, found, cards],
	);
	const table = useTable({
		key: "inventory",
		features,
		columns,
		data,
		getRowId: (row) => row.id,
		// The shared contract orders the rows, so the page and the API agree.
		manualSorting: true,
		state: { sorting },
		onSortingChange: setSorting,
	});
	const rows = table.getRowModel().rows;
	const virtualizer = useVirtualizer({
		count: compact ? 0 : rows.length,
		getScrollElement: () => scroll.current,
		estimateSize: () => 64,
		overscan: 6,
		useFlushSync: false,
	});
	type Shown = (typeof rows)[number];

	function select(row: Row) {
		if (row.host) selectDevice(row.host);
		if (row.service) selectService(row.service);
	}

	function clear() {
		setFilterInput("");
		setType("all");
		setCategory("");
		setRole("");
	}

	/** The kind an administrator may change, or nothing when the row only shows it. */
	const kindChoice = (row: Shown) =>
		row.original.host && onRoleChange ? (
			<select
				aria-label={`Kind for ${row.original.name}`}
				className="h-11 max-w-full bg-transparent text-xs"
				value={row.original.detail}
				onChange={(event) => {
					const host = row.original.host;
					if (host) onRoleChange(host, event.target.value);
				}}
			>
				{!homeKinds.includes(row.original.detail as HomeKind) && (
					<option value={row.original.detail}>{row.original.detail}</option>
				)}
				{homeKinds.map((kind) => (
					<option value={kind} key={kind}>
						{kind}
					</option>
				))}
			</select>
		) : null;

	const undoKind = (row: Shown) =>
		row.original.host &&
		onUndoRole &&
		undoRoleIds?.has(row.original.host.id) ? (
			<button
				type="button"
				className="min-h-11 text-xs text-primary"
				onClick={() => {
					const host = row.original.host;
					if (host) onUndoRole(host);
				}}
			>
				Undo kind
			</button>
		) : null;

	return (
		<section ref={card} className="hub-card space-y-3">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h2 className="hub-heading">Inventory search</h2>
					<p className="hub-caption">
						Sort, filter and open saved devices or services.
					</p>
				</div>
				<output className="hub-caption" aria-live="polite">
					{found.total} {found.total === 1 ? "item" : "items"}
				</output>
			</header>
			<div className="flex flex-wrap items-center gap-2">
				<label
					htmlFor="inventory-filter"
					className="relative block min-w-0 flex-1 basis-60"
				>
					<span className="sr-only">Filter inventory</span>
					<Search
						aria-hidden
						className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground"
					/>
					<Input
						id="inventory-filter"
						type="search"
						value={filterInput}
						onChange={(event) => {
							setFilterInput(event.target.value);
							setCards(cardPage);
						}}
						maxLength={searchLimits.text}
						placeholder="Filter by name, type, address, alias or status"
						autoComplete="off"
						className="h-11 pl-9"
					/>
				</label>
				<fieldset className="flex flex-wrap gap-1">
					<legend className="sr-only">Filter by type</legend>
					{types.map(([value, label]) => (
						<button
							key={value}
							type="button"
							aria-pressed={type === value}
							data-inventory-type={value}
							className="min-h-11 min-w-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
							onClick={() => {
								setType(value);
								setCards(cardPage);
							}}
						>
							{label}
						</button>
					))}
				</fieldset>
				<label className="hub-caption flex min-w-0 flex-1 basis-40 flex-col gap-1">
					Category
					<select
						aria-label="Filter by category"
						className="h-11 rounded-md border bg-card px-3 text-sm text-foreground"
						value={category}
						onChange={(event) => {
							setCategory(event.target.value);
							setCards(cardPage);
						}}
					>
						<option value="">All categories</option>
						{categories.map((value) => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
				</label>
				<label className="hub-caption flex min-w-0 flex-1 basis-40 flex-col gap-1">
					Device role
					<select
						aria-label="Filter by device role"
						className="h-11 rounded-md border bg-card px-3 text-sm text-foreground"
						value={role}
						onChange={(event) => {
							setRole(event.target.value);
							setCards(cardPage);
						}}
					>
						<option value="">All roles</option>
						{roles.map((value) => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
				</label>
			</div>
			{compact && rows.length > 0 && (
				<div className="flex flex-wrap items-end gap-2">
					<label className="hub-caption flex min-w-0 flex-1 basis-40 flex-col gap-1">
						Sort by
						<select
							aria-label="Sort inventory by"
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
									{inventorySearch.fields[id].label}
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
							data-inventory-reverse
							onClick={() =>
								setSorting([{ id: sorting[0].id, desc: !sorting[0].desc }])
							}
						>
							<ArrowUpDown aria-hidden /> Reverse order
						</Button>
					)}
				</div>
			)}
			{compact ? (
				<ul
					data-inventory-cards
					className="divide-y rounded-md border empty:hidden"
				>
					{rows.map((row) => (
						<li
							key={row.id}
							data-inventory-row={row.id}
							className="space-y-1 p-3"
						>
							<button
								type="button"
								className="flex min-h-11 w-full items-center justify-between gap-2 text-left font-medium hover:text-primary"
								onClick={() => select(row.original)}
							>
								<span className="min-w-0 [overflow-wrap:anywhere]">
									{row.original.name}
								</span>
								<ChevronRight
									aria-hidden
									className="size-5 shrink-0 text-muted-foreground"
								/>
							</button>
							<dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-sm [overflow-wrap:anywhere] sm:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
								<dt className="hub-caption">Type</dt>
								<dd>{`${row.original.type} · ${row.original.category ?? "Other"}`}</dd>
								<dt className="hub-caption">Address</dt>
								<dd>
									{row.original.address}
									{row.original.host?.aliasIps?.length ? (
										<span className="hub-caption block">
											Aliases: {row.original.host.aliasIps.join(", ")}
										</span>
									) : null}
								</dd>
								<dt className="hub-caption">Details</dt>
								<dd>{kindChoice(row) ?? row.original.detail}</dd>
								<dt className="hub-caption">Status</dt>
								<dd>{undoKind(row) ?? row.original.status}</dd>
							</dl>
						</li>
					))}
				</ul>
			) : (
				rows.length > 0 && (
					<div
						ref={scroll}
						className="overflow-y-auto rounded-md border"
						style={{ height: Math.min(384, rows.length * 64 + 42) }}
					>
						<table
							data-inventory-table
							className="grid w-full border-collapse text-left text-sm"
						>
							<thead className="sticky top-0 z-10 grid bg-card">
								{table.getHeaderGroups().map((group) => (
									<tr className="flex border-b" key={group.id}>
										{group.headers.map((header) => {
											// With no sort chosen the rows are in the list's default order.
											const sorted =
												header.column.getIsSorted() ||
												(!sorting.length &&
													header.column.id ===
														inventorySearch.defaultSort?.field &&
													"asc");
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
													className="flex min-w-0 items-center"
													// Shares of the card's width, so the table never grows past it.
													style={{ flex: `${header.getSize()} 1 0` }}
												>
													<button
														type="button"
														className="flex min-h-11 w-full min-w-0 items-center gap-2 px-3 font-medium hover:text-primary"
														onClick={header.column.getToggleSortingHandler()}
													>
														<span className="truncate">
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
							<tbody
								className="relative grid"
								style={{ height: virtualizer.getTotalSize() }}
							>
								{virtualizer.getVirtualItems().map((virtualRow) => {
									const row = rows[virtualRow.index];
									return (
										<tr
											key={row.id}
											data-inventory-row={row.id}
											className="absolute flex h-16 w-full items-center border-b hover:bg-accent/40"
											style={{ transform: `translateY(${virtualRow.start}px)` }}
										>
											{row.getAllCells().map((cell) => (
												<td
													key={cell.id}
													className="flex min-w-0 items-center px-3"
													style={{ flex: `${cell.column.getSize()} 1 0` }}
												>
													{cell.column.id === "name" ? (
														<button
															type="button"
															className="line-clamp-2 min-h-11 text-left font-medium [overflow-wrap:anywhere] hover:text-primary"
															title={row.original.name}
															onClick={() => select(row.original)}
														>
															{row.original.name}
														</button>
													) : cell.column.id === "address" &&
														row.original.host?.aliasIps?.length ? (
														<span
															className="min-w-0"
															title={`${row.original.address} · Aliases: ${row.original.host.aliasIps.join(", ")}`}
														>
															<span className="block truncate">
																{row.original.address}
															</span>
															<span className="hub-caption block truncate">
																Aliases: {row.original.host.aliasIps.join(", ")}
															</span>
														</span>
													) : (
														(cell.column.id === "detail" && kindChoice(row)) ||
														(cell.column.id === "status" && undoKind(row)) || (
															<span
																className="line-clamp-3 [overflow-wrap:anywhere]"
																title={String(cell.getValue())}
															>
																<table.FlexRender cell={cell} />
															</span>
														)
													)}
												</td>
											))}
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)
			)}
			{compact && found.total > rows.length && (
				<Button
					type="button"
					variant="outline"
					className="h-11 w-full"
					onClick={() => setCards((shown) => shown + cardPage)}
				>
					Show {Math.min(cardPage, found.total - rows.length)} more of{" "}
					{found.total}
				</Button>
			)}
			{!all.length ? (
				<p className="hub-caption">No devices or services are recorded yet.</p>
			) : (
				!found.total && (
					<div className="flex flex-wrap items-center gap-3">
						<p className="hub-caption">No inventory matches this filter.</p>
						<button type="button" className="hub-link" onClick={clear}>
							Clear search and filters
						</button>
					</div>
				)
			)}
		</section>
	);
}
