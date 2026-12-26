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
				service("dns", "gateway"),
				service("other"),
			]}
		/>,
	);
	expect(html).toContain("Exact values are available in the table below.");
	expect(html).toContain("Show exact service counts");
	expect(html).toContain("Unassigned");
	expect(html).toContain("3 recorded services");
});

it("renders an explicit empty state", () => {
	const html = renderToStaticMarkup(
		<ServiceHostChart hosts={hosts} services={[]} />,
	);
	expect(html).toContain("No services are recorded for this inventory.");
});
