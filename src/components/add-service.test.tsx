import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { dxp8800Inventory as inventory } from "./add-device.fixture";
import { AddService, ServiceReview } from "./add-service";
import { previewService, serviceHosts } from "./add-service-plan";

const service = {
	hostId: "nas",
	name: "Tautulli",
	category: "Media",
	port: "8181",
	scheme: "http" as const,
	container: "tautulli",
	label: "stats",
};

it("previews the inventory entry and unapplied DNS and proxy changes", () => {
	expect(previewService(inventory, service)).toEqual({
		conflict: undefined,
		hostname: { state: "available", fqdn: "stats.lab.example" },
		hostName: "Media NAS",
		dns: {
			provider: "Technitium",
			server: "192.0.2.11",
			record: "A stats.lab.example → 192.0.2.10",
		},
		proxy: {
			provider: "Caddy",
			route: "stats.lab.example → http://192.0.2.42:8181",
		},
		probe: "HTTP http://192.0.2.42:8181",
		kb: {
			id: "tautulli",
			name: "Tautulli",
			category: "Media",
			host: "nas",
			ip: "192.0.2.42",
			port: 8181,
			url: "http://192.0.2.42:8181",
			container: "tautulli",
		},
	});
});

it("only offers recorded hosts and blocks ID, port and missing-host conflicts", () => {
	expect(serviceHosts(inventory).map((h) => h.id)).toEqual(["nas"]);
	expect(
		previewService(inventory, { ...service, hostId: "dxp8800" }).conflict,
	).toBe("Choose a recorded device.");
	expect(
		previewService(inventory, { ...service, name: "Plex" }).conflict,
	).toContain("ID plex");
	expect(
		previewService(inventory, { ...service, port: "32400" }).conflict,
	).toContain("192.0.2.42:32400");
});

it("checks the proposed hostname and falls back to the endpoint only", () => {
	const taken = previewService(inventory, { ...service, label: "plex" });
	expect(taken.hostname).toMatchObject({
		state: "taken",
		owner: "Plex",
		suggestion: "tautulli.lab.example",
	});
	expect(taken.dns).toBeUndefined();
	const bare = previewService(inventory, { ...service, label: "" });
	expect(bare.hostname).toEqual({ state: "none" });
	expect(bare.proxy).toBeUndefined();
});

it("labels infrastructure as previews and claims no verification", () => {
	const html = renderToStaticMarkup(
		<ServiceReview
			preview={previewService(inventory, service)}
			sample={false}
		/>,
	);
	expect(html).toContain("Saved when you approve");
	expect(html).toContain("Preview only · Not applied");
	expect(html).toContain("Pending · A stats.lab.example → 192.0.2.10");
	expect(html).toContain("Unverified");
	expect(html).toContain("None requested or stored");
	expect(html).not.toMatch(
		/verified ·|online|passed|every \d+|password|token|secret/i,
	);
});

it("prefills only the sample flow and starts on the device step", () => {
	const props = {
		inventory,
		onSaved: async () => {},
		onView: () => {},
		onUnauthorized: () => {},
	};
	const sample = renderToStaticMarkup(<AddService {...props} sample />);
	const admin = renderToStaticMarkup(<AddService {...props} sample={false} />);
	expect(sample).toContain("Where does it run?");
	expect(admin).toContain("Where does it run?");
	expect(admin).not.toContain("Tautulli");
	expect(admin).toContain("Media NAS");
	expect(admin).not.toContain("UGREEN DXP8800<");
	expect(
		renderToStaticMarkup(<AddService {...props} sample={false} hostId="nas" />),
	).toContain("Service details");
});

it("prefills a Docker suggestion but still asks for the device", () => {
	const html = renderToStaticMarkup(
		<AddService
			inventory={inventory}
			sample={false}
			hostId="nas"
			suggestion={{
				key: "dock:container:abc",
				sourceName: "Media Docker",
				container: "bazarr",
				name: "bazarr",
				port: "",
				ports: [
					{ host: 6767, internal: 6767 },
					{ host: 8443, internal: 443 },
				],
				portsKnown: true,
			}}
			onSaved={async () => {}}
			onView={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(html).toContain("Where does it run?");
	expect(html).toContain('id="service-suggestion"');
	expect(html).toContain("6767 → 6767, 8443 → 443");
	expect(html).toContain("Enter the host port");
	expect(html).toContain("does not match the Docker connector address");
	expect(html).not.toContain('aria-pressed="true"');
});

it("prefills safe observed values from a service draft and still confirms host choice on step one", () => {
	const matchedHostHtml = renderToStaticMarkup(
		<AddService
			inventory={inventory}
			sample={false}
			draft={{
				key: "npm:1:proxy:1",
				sourceName: "Home Proxy",
				driverLabel: "NGINX Proxy Manager",
				name: "radarr",
				hostId: "nas",
				port: "7878",
				scheme: "http",
				label: "radarr",
				note: "From saved check of Home Proxy (NGINX Proxy Manager): route radarr.lab.example → http://192.0.2.42:7878.",
				caveats: [],
			}}
			onSaved={async () => {}}
			onView={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(matchedHostHtml).toContain("Where does it run?");
	expect(matchedHostHtml).toContain('id="service-suggestion"');
	expect(matchedHostHtml).toContain('aria-pressed="true"');
	expect(matchedHostHtml).toContain("does not probe or auto-save");

	const ambiguousHtml = renderToStaticMarkup(
		<AddService
			inventory={inventory}
			sample={false}
			draft={{
				key: "caddy:1:route:0",
				sourceName: "Edge Caddy",
				driverLabel: "Caddy",
				name: "books",
				note: "From saved check of Edge Caddy (Caddy): route books.lab.example.",
				caveats: [
					"Caddy route lists the matched hostname only — upstream host and port are not included in this reading.",
				],
			}}
			onSaved={async () => {}}
			onView={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(ambiguousHtml).toContain("Where does it run?");
	expect(ambiguousHtml).toContain('id="service-suggestion"');
	expect(ambiguousHtml).toContain("upstream host and port are not included");
	expect(ambiguousHtml).not.toContain('aria-pressed="true"');
});
