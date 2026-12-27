import { useDebouncedValue } from "@tanstack/react-pacer";
import {
	columnFilteringFeature,
	columnSizingFeature,
	createColumnHelper,
	createFilteredRowModel,
	createSortedRowModel,
	filterFns,
	globalFilteringFeature,
	rowSortingFeature,
	sortFns,
	tableFeatures,
	useTable,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowUpDown, Search } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { type HomeKind, homeKinds } from "#/lib/discovery/self-description";
import type { HubHost, HubService } from "./hub-data";
import { Input } from "./ui/input";

type InventoryRow = {
	id: string;
	name: string;
	type: "Device" | "Service";
	address: string;
	detail: string;
	status: string;
	host?: HubHost;
	service?: HubService;
};

const features = tableFeatures({
	columnFilteringFeature,
	columnSizingFeature,
	globalFilteringFeature,
	rowSortingFeature,
	filterFns,
	sortFns,
	filteredRowModel: createFilteredRowModel(),
	sortedRowModel: createSortedRowModel(),
});
const column = createColumnHelper<typeof features, InventoryRow>();
const columns = column.columns([
	column.accessor("name", { header: "Name", size: 220 }),
	column.accessor("type", { header: "Type", size: 100 }),
	column.accessor("address", { header: "Address", size: 190 }),
	column.accessor("detail", { header: "Details", size: 260 }),
	column.accessor("status", { header: "Status", size: 130 }),
]);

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
	const [globalFilter] = useDebouncedValue(filterInput, { wait: 200 });
	const scroll = useRef<HTMLDivElement>(null);
	const data = useMemo<InventoryRow[]>(
		() => [
			...hosts.map((host) => ({
				id: `host:${host.id}`,
				name: host.name,
				type: "Device" as const,
				address: host.ip,
				detail: host.role,
				status: host.status ?? "Recorded",
				host,
			})),
			...services.map((service) => ({
				id: `service:${service.id}`,
				name: service.name,
				type: "Service" as const,
				address: `${service.ip}:${service.port}`,
				detail: service.category,
				status: service.container ? "Container" : "Recorded",
				service,
			})),
		],
		[hosts, services],
	);
	const table = useTable({
		key: "inventory",
		features,
		columns,
		data,
		getRowId: (row) => row.id,
		// The debounced input owns the filter, so the table only reads it.
		state: { globalFilter },
	});
	const rows = table.getRowModel().rows;
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scroll.current,
		estimateSize: () => 64,
		overscan: 6,
		useFlushSync: false,
	});

	function select(row: InventoryRow) {
		if (row.host) selectDevice(row.host);
		if (row.service) selectService(row.service);
	}

	return (
		<section className="hub-card space-y-3">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h2 className="hub-heading">Inventory search</h2>
					<p className="hub-caption">
						Sort, filter and open saved devices or services.
					</p>
				</div>
				<span className="hub-caption">
					{rows.length} {rows.length === 1 ? "item" : "items"}
				</span>
			</header>
			<label htmlFor="inventory-filter" className="relative block max-w-xl">
				<span className="sr-only">Filter inventory</span>
				<Search
					aria-hidden
					className="pointer-events-none absolute top-3.5 left-3 size-4 text-muted-foreground"
				/>
				<Input
					id="inventory-filter"
					type="search"
					value={filterInput}
					onChange={(event) => setFilterInput(event.target.value)}
					placeholder="Filter by name, type, address or status"
					className="h-11 pl-9"
				/>
			</label>
			<div
				ref={scroll}
				className="overflow-auto rounded-md border"
				style={{ height: Math.min(384, rows.length * 64 + 42) }}
			>
				<table className="grid w-full min-w-[900px] border-collapse text-left text-sm">
					<thead className="sticky top-0 z-10 grid bg-card">
						{table.getHeaderGroups().map((group) => (
							<tr className="flex border-b" key={group.id}>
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
											className="flex items-center"
											style={{ width: header.getSize() }}
										>
											<button
												type="button"
												className="flex min-h-10 w-full items-center gap-2 px-3 font-medium hover:text-primary"
												onClick={header.column.getToggleSortingHandler()}
											>
												<table.FlexRender header={header} />
												<ArrowUpDown aria-hidden className="size-3.5" />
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
									className="absolute flex h-16 w-full items-center border-b hover:bg-accent/40"
									style={{ transform: `translateY(${virtualRow.start}px)` }}
								>
									{row.getAllCells().map((cell) => (
										<td
											key={cell.id}
											className="flex min-w-0 items-center px-3"
											style={{ width: cell.column.getSize() }}
										>
											{cell.column.id === "name" ? (
												<button
													type="button"
													className="truncate text-left font-medium hover:text-primary"
													onClick={() => select(row.original)}
												>
													{row.original.name}
												</button>
											) : cell.column.id === "detail" &&
												row.original.host &&
												onRoleChange ? (
												<select
													aria-label={`Kind for ${row.original.name}`}
													className="h-10 max-w-full bg-transparent text-xs"
													value={row.original.detail}
													onChange={(event) => {
														const host = row.original.host;
														if (host) onRoleChange(host, event.target.value);
													}}
												>
													{!homeKinds.includes(
														row.original.detail as HomeKind,
													) && (
														<option value={row.original.detail}>
															{row.original.detail}
														</option>
													)}
													{homeKinds.map((kind) => (
														<option value={kind} key={kind}>
															{kind}
														</option>
													))}
												</select>
											) : cell.column.id === "status" &&
												row.original.host &&
												onUndoRole &&
												undoRoleIds?.has(row.original.host.id) ? (
												<button
													type="button"
													className="min-h-10 text-xs text-primary"
													onClick={() => {
														const host = row.original.host;
														if (host) onUndoRole(host);
													}}
												>
													Undo kind
												</button>
											) : (
												<span className="truncate">
													<table.FlexRender cell={cell} />
												</span>
											)}
										</td>
									))}
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>
			{!rows.length && (
				<p className="hub-caption">No inventory matches this filter.</p>
			)}
		</section>
	);
}
