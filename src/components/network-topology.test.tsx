import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NetworkTopology, topologyModel } from "#/components/network-topology";
import type { KnowledgeArchive } from "#/lib/kb/archive";

const inventory = {
	domain: "home.example",
	network: {
		subnet: "192.0.2.0/24",
		gateway: {
			ip: "192.0.2.1",
			device: "Gateway",
			dhcpPool: "192.0.2.100–192.0.2.200",
			portForwards: [
				{ external: 8443, target: "192.0.2.10:443", service: "Plex" },
			],
		},
		dns: {
			provider: "Technitium",
			primary: "192.0.2.2",
			wildcardTarget: "192.0.2.1",
		},
	},
	hosts: [
		{
			id: "nas",
			name: "Media NAS",
			role: "Storage and Docker",
			ip: "192.0.2.10",
			aliasIps: ["192.0.2.110"],
		},
		{
			id: "gateway",
			name: "Gateway",
			role: "Private proxy",
			ip: "192.0.2.1",
		},
	],
	services: [
		{
			id: "plex",
			name: "Plex",
			category: "Media",
			host: "nas",
			ip: "192.0.2.10",
			port: 32400,
			domain: "plex.home.example",
			url: "https://plex.home.example",
		},
		{
			id: "sonarr",
			name: "Sonarr",
			category: "Automation",
			host: "nas",
			ip: "192.0.2.10",
			port: 8989,
			url: "http://192.0.2.10:8989",
		},
		{
			id: "orphan",
			name: "Orphan service",
			category: "Other",
			host: "missing-host",
			ip: "192.0.2.50",
			port: 8080,
			url: "http://192.0.2.50:8080",
		},
	],
	links: [
		{ from: "nas", to: "gateway", label: "HTTPS proxy", type: "route" },
		{ from: "ghost", to: "nas", label: "Broken reference" },
	],
} satisfies KnowledgeArchive["inventory"];

const callbacks = {
	inspect: () => undefined,
	selectDevice: () => undefined,
	selectService: () => undefined,
};

it("renders recorded relationships, aliases and unresolved references without inventing health", () => {
	const html = renderToStaticMarkup(
		<NetworkTopology inventory={inventory} {...callbacks} />,
	);

	expect(html).toContain(
		"Recorded relationships only · No live connectivity checks",
	);
	expect(html).toContain('aria-label="Inspect network record"');
	expect(html).toContain('aria-label="Inspect gateway record"');
	expect(html).toContain('aria-label="Inspect dns record"');
	expect(html).toContain('aria-label="Inspect device Media NAS"');
	expect(html).toContain('aria-label="Inspect service Plex"');
	expect(html).toContain("Aliases · 192.0.2.110");
	expect(html).toContain("Unresolved: ghost");
	expect(html).toContain("Unresolved host: missing-host");
	expect(html).toContain("2 unresolved");
	expect(html).toContain(
		'aria-label="Inspect link HTTPS proxy, Media NAS to Gateway"',
	);
	expect(html).not.toContain(">Online<");
	expect(html).not.toContain(">Connected<");
	expect(html).not.toContain(">Verified<");
});

it("filters by alias or service while retaining the host context", () => {
	const aliasMatch = topologyModel(inventory, "192.0.2.110");
	expect(aliasMatch.hosts.map((group) => group.host.name)).toEqual([
		"Media NAS",
	]);
	expect(aliasMatch.hosts[0]?.services.map((service) => service.name)).toEqual([
		"Plex",
		"Sonarr",
	]);

	const serviceMatch = topologyModel(inventory, "plex");
	expect(serviceMatch.hosts.map((group) => group.host.name)).toEqual([
		"Media NAS",
	]);
	expect(
		serviceMatch.hosts[0]?.services.map((service) => service.name),
	).toEqual(["Plex"]);
	expect(topologyModel(inventory, "no-such-record").resultCount).toBe(0);
});

it("keeps unresolved links and host assignments inspectable", () => {
	const model = topologyModel(inventory, "ghost");
	expect(model.links).toHaveLength(1);
	expect(model.links[0]?.unresolved).toBe(true);
	expect(model.links[0]?.from.name).toBe("Unresolved: ghost");

	const complete = topologyModel(inventory);
	expect(complete.unassigned.map((service) => service.name)).toEqual([
		"Orphan service",
	]);
	expect(complete.unresolvedCount).toBe(2);
	expect(
		complete.overview
			.find((card) => card.id === "gateway")
			?.fields.find(([label]) => label === "Port forwards")?.[1],
	).toBe("8443 → 192.0.2.10:443 · Plex");
});

it("renders empty, loading and error states with appropriate semantics", () => {
	const empty = renderToStaticMarkup(
		<NetworkTopology
			inventory={{ hosts: [], services: [], links: [] }}
			{...callbacks}
		/>,
	);
	expect(empty).toContain(
		"No network, device, service or link records are available",
	);

	const loading = renderToStaticMarkup(
		<NetworkTopology inventory={inventory} {...callbacks} loading />,
	);
	expect(loading).toContain('aria-busy="true"');
	expect(loading).toContain("<output");
	expect(loading).toContain("Loading recorded network relationships");

	const error = renderToStaticMarkup(
		<NetworkTopology inventory={inventory} {...callbacks} error />,
	);
	expect(error).toContain('role="alert"');
	expect(error).toContain("Topology is unavailable");
});
