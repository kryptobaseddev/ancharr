import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { AddDevice, NasConnection, OnboardingReview } from "./add-device";
import { dxp8800Inventory as inventory } from "./add-device.fixture";
import {
	previewOnboarding,
	switchProfile,
	synologyConnection,
} from "./add-device-plan";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const device = {
	name: "UGREEN DXP8800 Plus",
	ip: "192.0.2.60",
	port: "9443",
	scheme: "https" as const,
	label: "backup",
};
const planned = { id: "dxp8800", role: "Backup target" };

it("previews exact DNS, proxy, probe and inventory changes for a free hostname", () => {
	expect(previewOnboarding(inventory, device)).toEqual({
		hostId: "ugreen-dxp8800-plus",
		adminTarget: "https://192.0.2.60:9443",
		addressConflict: undefined,
		hostname: { state: "available", fqdn: "backup.lab.example" },
		dns: {
			provider: "Technitium",
			server: "192.0.2.11",
			record: "A backup.lab.example → 192.0.2.10",
		},
		proxy: {
			provider: "Caddy",
			route: "backup.lab.example → https://192.0.2.60:9443",
		},
		probe: "TCP 192.0.2.60:9443",
		kb: {
			id: "ugreen-dxp8800-plus",
			name: "UGREEN DXP8800 Plus",
			role: "Kind not known",
			ip: "192.0.2.60",
			url: "https://192.0.2.60:9443",
		},
	});
});

it("blocks primary, alias and ID collisions but allows the matching planned host", () => {
	expect(
		previewOnboarding(inventory, { ...device, ip: "192.0.2.42" })
			.addressConflict,
	).toContain("Media NAS");
	expect(
		previewOnboarding(inventory, { ...device, ip: "192.0.2.43" })
			.addressConflict,
	).toContain("alias");
	expect(
		previewOnboarding(inventory, { ...device, name: "NAS" }).addressConflict,
	).toContain("ID nas");
	const chosen = previewOnboarding(
		inventory,
		{ ...device, name: "UGREEN DXP8800", ip: "192.0.2.53" },
		{ planned },
	);
	expect(chosen.addressConflict).toBeUndefined();
	expect(chosen.kb).toMatchObject({ id: "dxp8800", role: "Backup target" });
});

it("flags names held by services, host URLs and host IDs and suggests a free one", () => {
	for (const [label, owner, existing] of [
		["plex", "Plex", "192.0.2.42"],
		["PROXY", "Caddy", "192.0.2.10"],
		["nas", "Media NAS", "192.0.2.42"],
		["dxp8800", "UGREEN DXP8800", "192.0.2.53"],
	]) {
		const { hostname, dns, proxy } = previewOnboarding(inventory, {
			...device,
			label,
		});
		expect(hostname).toMatchObject({ state: "taken", owner, existing });
		expect(hostname).toHaveProperty(
			"suggestion",
			"ugreen-dxp8800-plus.lab.example",
		);
		expect(dns).toBeUndefined();
		expect(proxy).toBeUndefined();
	}
	// Choosing the planned host frees its own ID as a hostname.
	expect(
		previewOnboarding(inventory, { ...device, label: "dxp8800" }, { planned })
			.hostname.state,
	).toBe("available");
});

it("falls back to IP only without a label or a domain", () => {
	for (const preview of [
		previewOnboarding(inventory, { ...device, label: "" }),
		previewOnboarding({ ...inventory, domain: undefined }, device),
	]) {
		expect(preview.hostname).toEqual({ state: "none" });
		expect(preview.dns).toBeUndefined();
		expect(preview.proxy).toBeUndefined();
	}
});

it("labels every infrastructure change as an unapplied preview", () => {
	const html = renderToStaticMarkup(
		<OnboardingReview
			preview={previewOnboarding(inventory, device)}
			sample={false}
		/>,
	);
	expect(html).toContain("Saved when you approve");
	expect(html).toContain("Preview only · Not applied");
	expect(html).toContain("A backup.lab.example → 192.0.2.10");
	expect(html).toContain("TCP 192.0.2.60:9443 · Not run");
	expect(html).toContain("Unverified");
	expect(html).not.toMatch(/password|token|secret/i);
});

it("prefills only the sample flow and starts at the device step", () => {
	const props = {
		inventory,
		onSaved: async () => {},
		onView: () => {},
		onUnauthorized: () => {},
	};
	const sample = renderToStaticMarkup(<AddDevice {...props} sample />);
	const admin = renderToStaticMarkup(<AddDevice {...props} sample={false} />);
	expect(sample).toContain('value="Backup NAS"');
	for (const id of ["name", "ip", "port"]) {
		expect(sample).not.toContain(`aria-describedby="device-${id}-error"`);
	}
	expect(admin).not.toContain('value="Backup NAS"');
	for (const html of [sample, admin]) {
		expect(html).toContain('aria-label="Setup steps"');
		expect(html).toContain("Planned · 192.0.2.53");
		expect(html).not.toContain('id="device-label"');
	}
});

it("links field errors only while they exist, including hostname status", async () => {
	const props = {
		inventory,
		onSaved: async () => {},
		onView: () => {},
		onUnauthorized: () => {},
	};
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(<AddDevice {...props} sample />);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const element = (id: string) =>
		mounted.root.findAll(
			(node) => typeof node.type === "string" && node.props.id === id,
		)[0];
	const change = (id: string, value: string) => {
		element(id).props.onChange({ target: { value } });
	};
	const submit = async () => {
		await act(async () => {
			mounted.root.findByType("form").props.onSubmit({
				preventDefault() {},
				stopPropagation() {},
			});
		});
	};

	for (const id of ["name", "ip", "port"]) {
		expect(element(`device-${id}`).props["aria-describedby"]).toBeUndefined();
	}
	act(() => {
		change("device-name", "x");
		change("device-ip", "invalid");
		change("device-port", "0");
	});
	await submit();
	for (const id of ["name", "ip", "port"]) {
		const errorId = `device-${id}-error`;
		expect(element(`device-${id}`).props["aria-describedby"]).toBe(errorId);
		expect(element(errorId).props.role).toBe("alert");
	}

	act(() => {
		change("device-name", "Backup NAS");
		change("device-ip", "192.168.1.53");
		change("device-port", "9443");
	});
	await submit();
	expect(element("device-label").props["aria-describedby"]).toBe(
		"device-label-status",
	);
	expect(element("device-label-status").props["aria-live"]).toBe("polite");
	act(() => change("device-label", "-invalid"));
	await submit();
	expect(element("device-label").props["aria-describedby"]).toBe(
		"device-label-error device-label-status",
	);
	expect(element("device-label-error").props.role).toBe("alert");
	expect(element("device-label-status").props["aria-live"]).toBe("polite");
});

const dsm: Provider = {
	id: "dsm-1",
	driver: "synology",
	name: "Archive DSM",
	baseUrl: "https://192.0.2.61:5001",
	updatedAt: "2026-01-01T00:00:00.000Z",
	reading: {
		ok: true,
		checkedAt: "2026-01-02T03:04:05.000Z",
		detail: "ok",
		items: [],
	},
	schedule: {
		intervalMinutes: 60,
		nextAt: "2026-01-02T04:04:05.000Z",
		failures: 0,
	},
};

it("switches Synology defaults only for untouched port and protocol", () => {
	expect(
		switchProfile({ port: "9443", scheme: "https" }, "generic", "synology"),
	).toEqual({ port: "5001", scheme: "https" });
	expect(
		switchProfile({ port: "5001", scheme: "https" }, "synology", "generic"),
	).toEqual({ port: "9443", scheme: "https" });
	expect(
		switchProfile({ port: "8443", scheme: "http" }, "generic", "synology"),
	).toEqual({ port: "8443", scheme: "http" });
	expect(
		switchProfile({ port: "5443", scheme: "https" }, "synology", "generic"),
	).toEqual({ port: "5443", scheme: "https" });
});

it("records the Synology role but keeps a planned host's own role", () => {
	const syn = { ...device, port: "5001" };
	expect(previewOnboarding(inventory, syn, { profile: "synology" }).kb).toEqual(
		expect.objectContaining({
			role: "Synology NAS",
			url: "https://192.0.2.60:5001",
		}),
	);
	expect(
		previewOnboarding(inventory, syn, { profile: "synology", planned }).kb.role,
	).toBe("Backup target");
	expect(previewOnboarding(inventory, device).kb.role).toBe("Kind not known");
});

it("matches a saved Synology connection by exact IP only", () => {
	expect(synologyConnection([dsm], "192.0.2.61")).toEqual({
		id: "dsm-1",
		name: "Archive DSM",
		check: { state: "succeeded", at: "2026-01-02T03:04:05.000Z" },
		schedule: "Every hour",
	});
	for (const ip of ["192.0.2.6", "192.0.2.611", ""])
		expect(synologyConnection([dsm], ip)).toBeUndefined();
	expect(
		synologyConnection([{ ...dsm, driver: "ugreen" }], "192.0.2.61"),
	).toBeUndefined();
	expect(
		synologyConnection(
			[dsm, { ...dsm, id: "dsm-2", baseUrl: "http://192.0.2.61:5000" }],
			"192.0.2.61",
		),
	).toEqual({ ambiguous: 2 });
	expect(
		synologyConnection([{ ...dsm, baseUrl: "not a url" }], "192.0.2.61"),
	).toBeUndefined();
	expect(
		synologyConnection(
			[
				{
					...dsm,
					schedule: undefined,
					reading: {
						ok: false,
						checkedAt: "2026-01-02T03:04:05.000Z",
						detail: "failed",
						items: [],
					},
				},
			],
			"192.0.2.61",
		),
	).toMatchObject({
		check: { state: "failed" },
		schedule: "Automatic checks off",
	});
	expect(
		synologyConnection([{ ...dsm, reading: undefined }], "192.0.2.61"),
	).toMatchObject({ check: { state: "none" } });
});

it("labels connection evidence without claiming pairing, monitoring or verification", () => {
	const render = (props: Partial<Parameters<typeof NasConnection>[0]>) =>
		renderToStaticMarkup(
			<NasConnection ip="192.0.2.61" sample={false} {...props} />,
		);
	const known = render({ providers: [dsm], onConnections: () => {} });
	expect(known).toContain("Archive DSM · Address 192.0.2.61");
	expect(known).toContain("Succeeded · ");
	expect(known).toContain("Every hour");
	expect(known).toContain("not a check of this device");
	expect(known).not.toContain("Open Connections");
	const missing = render({ providers: [], onConnections: () => {} });
	expect(missing).toContain("None saved for 192.0.2.61");
	expect(missing).toContain("Open Connections");
	expect(render({ providers: [] })).not.toContain("Open Connections");
	const twice = render({
		providers: [dsm, { ...dsm, id: "dsm-2" }],
		onConnections: () => {},
	});
	expect(twice).toContain("Ambiguous · 2 saved connections use 192.0.2.61");
	expect(twice).toContain("Open Connections");
	expect(twice).not.toContain("Archive DSM");
	const unknown = render({ onConnections: () => {} });
	expect(unknown).toContain("Unavailable · Saved connections not loaded");
	expect(unknown).not.toContain("Open Connections");
	const sample = render({ sample: true, providers: [dsm] });
	expect(sample).toContain("Sample · None in this tab");
	expect(sample).not.toContain("Archive DSM");
	for (const html of [known, missing, twice, unknown, sample]) {
		expect(html).toContain("does not pair, contact or monitor it");
		expect(html).not.toMatch(
			/\bready\b|paired|monitoring active|https verified|password|token|secret/i,
		);
	}
});

it("offers the explicit Generic or Synology choice on the manual path", () => {
	const html = renderToStaticMarkup(
		<AddDevice
			inventory={inventory}
			sample={false}
			onSaved={async () => {}}
			onView={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(html).toContain("Device type");
	expect(html).toContain('checked="" value="generic"');
	expect(html).not.toContain('checked="" value="synology"');
	expect(html).toContain("Synology DSM");
	expect(html).toContain('value="9443"');
	expect(html).toContain('id="device-ip"');
});

it("prefills only safe observed values from a source suggestion draft and keeps manual approval", () => {
	const dnsHtml = renderToStaticMarkup(
		<AddDevice
			inventory={inventory}
			sample={false}
			draft={{
				key: "pihole:1:host:edge.lab.example",
				sourceName: "LAN Pi-hole",
				driverLabel: "Pi-hole",
				name: "edge",
				ip: "192.0.2.88",
				label: "edge",
				note: "From saved check of LAN Pi-hole (Pi-hole): local DNS edge.lab.example → 192.0.2.88.",
				caveats: [
					"Local DNS record could point to a reverse proxy, alias, or host — confirm before saving.",
				],
			}}
			onSaved={async () => {}}
			onView={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(dnsHtml).toContain('id="device-suggestion"');
	expect(dnsHtml).toContain('value="edge"');
	expect(dnsHtml).toContain('value="192.0.2.88"');
	expect(dnsHtml).toContain("does not probe or auto-save");

	const tailscaleHtml = renderToStaticMarkup(
		<AddDevice
			inventory={inventory}
			sample={false}
			draft={{
				key: "tailscale:1:node:archive",
				sourceName: "Archive DSM",
				driverLabel: "Synology NAS",
				name: "Archive NAS",
				profile: "synology",
				note: "From saved Synology NAS export (Archive DSM): 4 storage items.",
				caveats: [
					"Saved NAS export address may be an exporter host rather than the NAS admin IP — enter and verify the device address in Add Device.",
				],
			}}
			onSaved={async () => {}}
			onView={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(tailscaleHtml).toContain('id="device-suggestion"');
	expect(tailscaleHtml).toContain('value="Archive NAS"');
	expect(tailscaleHtml).toContain('checked="" value="synology"');
	expect(tailscaleHtml).toContain('value="5001"');
	expect(tailscaleHtml).toContain('name="ip" value=""');
});
