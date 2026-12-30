import { barX, defineChart } from "@tanstack/charts";
import { Chart } from "@tanstack/charts/react";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { useMemo } from "react";
import type { HubHost, HubService } from "./hub-data";

type Row = { id: string; host: string; count: number };

function countServices(
	hosts: readonly HubHost[],
	services: readonly HubService[],
) {
	const known = new Map(hosts.map((host) => [host.id, 0]));
	let unassigned = 0;
	for (const service of services) {
		if (service.host && known.has(service.host))
			known.set(service.host, (known.get(service.host) ?? 0) + 1);
		else unassigned += 1;
	}
	const rows: Row[] = hosts.map((host) => ({
		id: host.id,
		host: host.name,
		count: known.get(host.id) ?? 0,
	}));
	if (unassigned)
		rows.push({ id: "unassigned", host: "Unassigned", count: unassigned });
	return rows;
}

export function ServiceHostChart({
	hosts,
	services,
}: {
	hosts: readonly HubHost[];
	services: readonly HubService[];
}) {
	const rows = useMemo(() => countServices(hosts, services), [hosts, services]);
	const definition = useMemo(() => {
		const maximum = Math.max(0, ...rows.map((row) => row.count));
		const step = Math.max(1, Math.ceil(maximum / 5));
		const ticks = Array.from(
			{ length: Math.floor(maximum / step) + 1 },
			(_, index) => index * step,
		);
		return defineChart({
			marks: [
				barX(rows, {
					x: "count",
					y: "host",
					key: "id",
					fill: "var(--ancharr-accent)",
					maxThickness: 28,
					radius: 4,
				}),
			],
			scales: {
				x: {
					scale: scaleLinear,
					grid: { stroke: "var(--ancharr-border)" },
					axis: {
						label: "Recorded services",
						ticks: { values: ticks, format: String },
					},
				},
				y: {
					scale: () => scaleBand().padding(0.22),
					axis: { line: false, ticks: { line: false } },
				},
			},
			theme: {
				foreground: "var(--ancharr-text)",
				muted: "var(--ancharr-secondary)",
				grid: "var(--ancharr-border)",
				background: "var(--ancharr-surface)",
				palette: ["var(--ancharr-accent)"],
			},
			pointer: false,
			keyboard: false,
			tooltip: false,
			svgAnimation: false,
		});
	}, [rows]);

	return (
		<section
			className="hub-card space-y-4"
			aria-labelledby="service-chart-title"
		>
			<div>
				<h2 id="service-chart-title" className="hub-heading">
					Services by host
				</h2>
				<p className="hub-caption mt-1">
					{services.length} recorded{" "}
					{services.length === 1 ? "service" : "services"} across the current
					inventory.
				</p>
			</div>
			{services.length === 0 ? (
				<p className="hub-caption">
					No services are recorded for this inventory.
				</p>
			) : (
				<>
					<Chart
						definition={definition}
						height={Math.max(200, rows.length * 48 + 64)}
						initialWidth={720}
						className="w-full"
						ariaLabel="Service counts by host"
						ariaDescription="Recorded service counts from the current inventory. Exact values are available in the list below."
					/>
					<details>
						<summary className="hub-link">Show exact service counts</summary>
						<dl className="mt-2 text-sm">
							{rows.map((row) => (
								<div
									key={row.id}
									className="flex justify-between gap-3 border-b py-2 last:border-b-0"
								>
									<dt className="min-w-0 wrap-anywhere">{row.host}</dt>
									<dd>{row.count}</dd>
								</div>
							))}
						</dl>
					</details>
				</>
			)}
		</section>
	);
}
