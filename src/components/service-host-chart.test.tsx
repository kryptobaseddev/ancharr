import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { HubService } from "./hub-data";
import { ServiceHostChart } from "./service-host-chart";

const hosts = [
	{ id: "nas", name: "Media NAS", role: "NAS", ip: "192.0.2.42" },
	{ id: "gateway", name: "Gateway", role: "Router", ip: "192.0.2.10" },
];
const service = (id: string, host?: string): HubService => ({
	id,
	name: id,
	category: "Media",
	ip: "192.0.2.42",
	port: 8096,
	url: `https://${id}.example`,
	host,
});

it("provides exact accessible counts, including unassigned services", () => {
	const html = renderToStaticMarkup(
		<ServiceHostChart
			hosts={hosts}
			services={[
				service("plex", "nas"),
				service("photos", "nas"),
				service("dns", "gateway"),
				service("other"),
			]}
		/>,
	);
	expect(html).toContain("Exact values are available in the list below.");
	expect(html).toContain("Show exact service counts");
	for (const [host, count] of [
		["Media NAS", 2],
		["Gateway", 1],
		["Unassigned", 1],
	])
		expect(html).toMatch(new RegExp(`${host}</dt><dd[^>]*>${count}</dd>`));
	// Rows at every width: a table is not shown on phones and tablets.
	expect(html).not.toContain("<table");
	expect(html).toContain("4 recorded services");
});

it("renders an explicit empty state", () => {
	const html = renderToStaticMarkup(
		<ServiceHostChart hosts={hosts} services={[]} />,
	);
	expect(html).toContain("No services are recorded for this inventory.");
});
