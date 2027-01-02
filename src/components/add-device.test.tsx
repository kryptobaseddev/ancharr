import { StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { setOnlineStatusForTests } from "#/lib/offline-status";
import { AddDevice, NasConnection, OnboardingReview } from "./add-device";
import {
	dxp8800Inventory as inventory,
	syntheticDnsProvider,
} from "./add-device.fixture";
import {
	hostnameSuggestions,
	previewOnboarding,
	savedScanDevices,
	savedScanSummary,
	switchProfile,
	synologyConnection,
} from "./add-device-plan";
import { deviceCategory } from "./device-filter";
import type { SetupRunView } from "./setup-agent-client";

const sessionRequestMock = vi.hoisted(() => vi.fn());
vi.mock("#/lib/owner-request", async (original) => ({
	...(await original<typeof import("#/lib/owner-request")>()),
	sessionRequest: sessionRequestMock,
}));

beforeEach(() => {
	sessionRequestMock.mockReset();
	sessionRequestMock.mockImplementation(
		async (_path: string, data?: unknown) => ({
			job: {
				id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0d",
				planHash: "e".repeat(64),
				status:
					typeof data === "object" && data !== null && "approve" in data
						? "succeeded"
						: "pending",
			},
		}),
	);
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function nodeText(node: ReactTestInstance): string {
	return node.children
		.map((child) => (typeof child === "string" ? child : nodeText(child)))
		.join(" ");
}

const device = {
	name: "UGREEN DXP8800 Plus",
	ip: "192.0.2.60",
	port: "9443",
	scheme: "https" as const,
	label: "backup",
};
const planned = { id: "dxp8800", role: "Backup target" };

const scanView: SetupRunView = {
	run: {
		id: "synthetic-scan",
		status: "completed",
		phase: "report",
		pauseReason: null,
		pace: "normal",
		scope: { ranges: ["192.0.2.0/24"] },
		budget: { maxSteps: 0, maxTokens: 0, maxDurationMs: 0 },
		usage: { steps: 0, tokens: 0, activeMs: 0 },
		model: false,
		createdAt: "2026-01-02T03:00:00.000Z",
		updatedAt: "2026-01-02T03:04:05.000Z",
		finishedAt: "2026-01-02T03:04:05.000Z",
		error: null,
	},
	devices: [
		{
			ip: "192.0.2.42",
			seenAt: "2026-01-02T03:01:00.000Z",
			knownAs: "Recorded NAS",
			says: { kind: "NAS" },
		},
		{
			ip: "192.0.2.43",
			seenAt: "2026-01-02T03:01:01.000Z",
			knownAs: "Recorded alias",
		},
		{
			ip: "192.0.2.53",
			seenAt: "2026-01-02T03:01:02.000Z",
			knownAs: "Already planned",
		},
		{
			ip: "192.0.2.60",
			seenAt: "2026-01-02T03:01:03.000Z",
			knownAs: "Backup server",
			ownName: true,
			says: { kind: "NAS", product: "Example NAS" },
		},
		{
			ip: "192.0.2.61",
			seenAt: "2026-01-02T03:01:04.000Z",
			says: { product: "Example Printer" },
		},
		{ ip: "192.0.2.62", seenAt: "2026-01-02T03:01:05.000Z" },
	],
	work: [],
	questions: [],
	changes: [],
	events: [],
	plans: [],
	planHash: null,
	progress: null,
};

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

it("checks saved DNS records, names their source, and suggests a name free in both sources", () => {
	const checkedAt = "2026-01-02T03:04:05.000Z";
	const record = {
		id: "record:A:backup.lab.example:192.0.2.99",
		name: "backup.lab.example",
		kind: "dns" as const,
		status: "active",
		detail: "192.0.2.99",
		labels: { type: "A" },
	};
	const providers = [syntheticDnsProvider({ checkedAt, items: [record] })];
	const dns = { providers, now: Date.parse(checkedAt) };
	const result = previewOnboarding(inventory, device, { dns });
	expect(result.hostname).toMatchObject({
		state: "taken",
		owner: "Private DNS",
		existing: "192.0.2.99",
		source: "Saved DNS reading · Private DNS · A",
		suggestion: "ugreen-dxp8800-plus.lab.example",
	});
	expect(result.dns).toBeUndefined();

	const both = previewOnboarding(
		inventory,
		{ ...device, label: "nas" },
		{
			dns: {
				providers: [
					syntheticDnsProvider({
						checkedAt,
						items: [{ ...record, name: "nas.lab.example" }],
					}),
				],
				now: Date.parse(checkedAt),
			},
		},
	);
	expect(both.hostname).toMatchObject({ state: "taken" });
	if (both.hostname.state !== "taken") throw new Error("Expected a conflict");
	expect(both.hostname.source).toContain("KB inventory · Media NAS");
	expect(both.hostname.source).toContain("Saved DNS reading · Private DNS · A");
});

it("checks AdGuard Home rewrites including wildcards, CNAMEs, disabled entries and A exceptions", () => {
	const checkedAt = "2026-01-02T03:04:05.000Z";
	const adguardProvider = (
		items: NonNullable<Provider["reading"]>["items"],
	): Provider => ({
		id: "adguard-1",
		name: "AdGuard Home",
		driver: "adguard",
		baseUrl: "http://192.0.2.53:3000",
		updatedAt: checkedAt,
		reading: {
			ok: true,
			checkedAt,
			detail: "Active",
			items: [
				{
					id: "adguard:status",
					name: "DNS protection",
					kind: "service",
					status: "Active",
					detail: "v0.107.68 · 2 rewrites",
				},
				...items,
			],
		},
	});
	const checkWith = (items: NonNullable<Provider["reading"]>["items"]) =>
		previewOnboarding(inventory, device, {
			dns: { providers: [adguardProvider(items)], now: Date.parse(checkedAt) },
		}).hostname;

	// Wildcard rewrite covers backup.lab.example via nameCovers.
	expect(
		checkWith([
			{
				id: "rewrite:*.lab.example:192.0.2.10",
				name: "*.lab.example",
				kind: "dns",
				status: "local",
				detail: "192.0.2.10",
				labels: { type: "A" },
			},
		]),
	).toMatchObject({
		state: "taken",
		owner: "AdGuard Home",
		existing: "192.0.2.10",
		source: "Saved DNS reading · AdGuard Home · A",
	});

	// CNAME rewrite also blocks the name.
	expect(
		checkWith([
			{
				id: "rewrite:backup.lab.example:nas.lab.example",
				name: "backup.lab.example",
				kind: "dns",
				status: "local",
				detail: "CNAME nas.lab.example",
				labels: { type: "CNAME" },
			},
		]),
	).toMatchObject({
		state: "taken",
		owner: "AdGuard Home",
		existing: "CNAME nas.lab.example",
		source: "Saved DNS reading · AdGuard Home · CNAME",
	});

	// An enabled AAAA rewrite owns the hostname even though it has no A address.
	expect(
		checkWith([
			{
				id: "rewrite:backup.lab.example:fd00::10",
				name: "backup.lab.example",
				kind: "dns",
				status: "local",
				detail: "AAAA fd00::10",
				labels: { type: "AAAA" },
			},
		]),
	).toMatchObject({
		state: "taken",
		owner: "AdGuard Home",
		existing: "AAAA fd00::10",
		source: "Saved DNS reading · AdGuard Home · AAAA",
	});

	// A disabled AAAA rewrite alone leaves the name available.
	expect(
		checkWith([
			{
				id: "rewrite:backup.lab.example:fd00::99",
				name: "backup.lab.example",
				kind: "dns",
				status: "disabled",
				detail: "AAAA fd00::99",
				labels: { type: "AAAA" },
			},
		]),
	).toEqual({ state: "available", fqdn: "backup.lab.example" });

	// Every enabled match, including an upstream or empty-answer exception, blocks availability.
	for (const exception of [
		{
			id: "rewrite:backup.lab.example:A",
			labels: { type: "A", exception: "true" },
		},
		{
			id: "rewrite:backup.lab.example:AAAA",
			labels: { type: "AAAA", exception: "true" },
		},
		{
			id: "rewrite:backup.lab.example:CNAME-exception",
			labels: { type: "CNAME", exception: "true" },
		},
	]) {
		expect(
			checkWith([
				{
					id: "rewrite:*.lab.example:192.0.2.10",
					name: "*.lab.example",
					kind: "dns",
					status: "local",
					detail: "192.0.2.10",
					labels: { type: "A" },
				},
				{
					...exception,
					name: "backup.lab.example",
					kind: "dns",
					status: "exception",
					detail: "Pass through to upstream",
				},
			]),
		).toMatchObject({ state: "taken", owner: "AdGuard Home" });
	}
});

it("distinguishes missing, stale, failed, and incomplete DNS readings from availability", () => {
	const now = Date.parse("2026-01-03T03:04:05.000Z");
	const stale = syntheticDnsProvider({ checkedAt: "2026-01-01T03:04:05.000Z" });
	const missing = { ...syntheticDnsProvider(), reading: undefined };
	const failed = {
		...syntheticDnsProvider(),
		reading: {
			ok: false,
			checkedAt: "2026-01-03T03:04:05.000Z",
			detail: "Synthetic failure",
			items: [],
		},
	};
	const incomplete = syntheticDnsProvider({
		checkedAt: "2026-01-03T03:04:05.000Z",
	});
	incomplete.reading?.items.forEach((item) => {
		if (item.id.startsWith("zone:")) item.labels = { records: "partial" };
	});
	for (const providers of [
		undefined,
		[],
		[missing],
		[stale],
		[failed],
		[incomplete],
	]) {
		const { hostname, dns } = previewOnboarding(inventory, device, {
			dns: { providers, now },
		});
		expect(hostname.state).toBe("unknown");
		expect(dns).toBeUndefined();
		if (hostname.state === "unknown") {
			expect(hostname.reason).toMatch(/availability is unknown/i);
		}
	}
	const staleResult = previewOnboarding(inventory, device, {
		dns: { providers: [stale], now },
	}).hostname;
	expect(staleResult).toMatchObject({
		state: "unknown",
		reason: expect.stringContaining("out of date"),
	});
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
		onOverview: () => {},
		onCancel: () => {},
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

it("lists only unrecorded saved-scan devices with type and observation time", () => {
	const devices = savedScanDevices(scanView, inventory);
	expect(devices.map((device) => device.ip)).toEqual([
		"192.0.2.60",
		"192.0.2.61",
		"192.0.2.62",
	]);
	expect(devices[0]).toMatchObject({
		name: "Backup server",
		nameSource: "Name reported by the device; not confirmed",
		likelyType: "NAS",
		seenAt: "2026-01-02T03:01:03.000Z",
	});
	expect(devices[1]).toMatchObject({
		name: "Example Printer",
		likelyType: "Type not reported",
	});
	expect(devices[2]).toMatchObject({
		name: "",
		nameSource: "No name reported; enter one manually",
	});
	expect(savedScanDevices(null, inventory)).toEqual([]);
	expect(
		savedScanDevices(
			{ ...scanView, devices: [{ ip: "192.0.2.60" }] },
			inventory,
		)[0].seenAt,
	).toBe(scanView.run.finishedAt);
});

it("reports the saved scan count and recorded network without inventing missing data", () => {
	expect(savedScanSummary(scanView, inventory)).toEqual({
		count: 6,
		network: "192.0.2.0/24",
	});
	expect(
		savedScanSummary(scanView, {
			...inventory,
			network: { subnet: "198.51.100.0/24" },
		}),
	).toEqual({ count: 6, network: "192.0.2.0/24" });
	expect(savedScanSummary(null, inventory)).toBeUndefined();
	expect(
		savedScanSummary(
			{
				...scanView,
				devices: [],
				run: { ...scanView.run, scope: { ranges: [] } },
			},
			{ ...inventory, network: { subnet: "198.51.100.0/24" } },
		),
	).toEqual({ count: 0, network: "198.51.100.0/24" });
	expect(
		savedScanSummary(
			{
				...scanView,
				devices: [],
				run: { ...scanView.run, scope: { ranges: [] } },
			},
			inventory,
		),
	).toEqual({ count: 0, network: undefined });
});

it("checks suggested names as available or already used, and unknown without saved DNS data", () => {
	const checkedAt = "2026-01-02T03:04:05.000Z";
	const providers = [syntheticDnsProvider({ checkedAt })];
	const values = { ...device, label: "nas" };
	const checked = hostnameSuggestions(inventory, values, {
		dns: { providers, now: Date.parse(checkedAt) },
	});
	expect(checked.map(({ label }) => label)).toEqual([
		"nas",
		"ugreen-dxp8800-plus",
		"ugreen-dxp8800-plus-2",
		"ugreen-dxp8800-plus-3",
	]);
	expect(checked.map(({ check }) => check.state)).toEqual([
		"taken",
		"available",
		"available",
		"available",
	]);

	const unknown = hostnameSuggestions(
		inventory,
		{ ...values, label: "" },
		{
			dns: { providers: undefined, now: Date.parse(checkedAt) },
		},
	);
	expect(unknown.length).toBeGreaterThan(0);
	expect(unknown.every(({ check }) => check.state === "unknown")).toBe(true);
	expect(
		hostnameSuggestions({ ...inventory, domain: undefined }, values),
	).toEqual([]);
});

it("shows saved results, manual entry, empty states, and the desktop two-column layout", () => {
	const props = {
		inventory,
		sample: false,
		onSaved: async () => {},
		onView: () => {},
		onOverview: () => {},
		onCancel: () => {},
		onUnauthorized: () => {},
	};
	const html = renderToStaticMarkup(<AddDevice {...props} scan={scanView} />);
	expect(html).toContain("Saved scan results");
	expect(html).toContain("Opening Add Device never starts a scan");
	expect(html).toContain("6 devices found · 192.0.2.0/24");
	expect(html).toContain("Backup server");
	expect(html).toContain("192.0.2.60 · NAS");
	expect(html).toContain("Seen ");
	expect(html).not.toContain("Recorded alias");
	expect(html).toContain("Enter address manually");
	expect(html).toContain("lg:grid-cols-2");
	expect(html).toContain('id="device-name"');

	const empty = renderToStaticMarkup(<AddDevice {...props} />);
	expect(empty).toContain("No saved scan results yet");
	expect(empty).not.toContain("data-saved-scan-summary");
	expect(empty).toContain("Show approved LANs");
	expect(empty).toContain('id="device-ip"');
	const loading = renderToStaticMarkup(<AddDevice {...props} scanPending />);
	expect(loading).toContain("Loading saved scan results");
	expect(loading).not.toContain("No saved scan results yet");
	const failed = renderToStaticMarkup(<AddDevice {...props} scanFailed />);
	expect(failed).toContain("Saved scan results could not be read");
	expect(failed).not.toContain("No saved scan results yet");
	const recorded = renderToStaticMarkup(
		<AddDevice
			{...props}
			scan={{ ...scanView, devices: scanView.devices?.slice(0, 3) }}
		/>,
	);
	expect(recorded).toContain("No unrecorded devices in this saved scan");
});

it("navigation.csv line 8 enters a blank Generic manual form", () => {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const input = (id: string) => mounted.root.findByProps({ id });
	const profile = (value: string) =>
		mounted.root.find(
			(node) =>
				node.type === "input" &&
				node.props.name === "device-profile" &&
				node.props.value === value,
		);
	act(() => profile("homebridge").props.onChange());
	expect(input("device-name").props.value).toBe("Homebridge");
	act(() => profile("peripheral").props.onChange());
	expect(input("device-name").props.value).toBe("Peripheral");
	act(() => profile("storage").props.onChange());
	expect(input("device-name").props.value).toBe("Backup NAS");
	act(() =>
		input("device-name").props.onChange({ target: { value: "My storage" } }),
	);
	act(() => profile("synology").props.onChange());
	expect(input("device-name").props.value).toBe("My storage");
	expect(input("device-port").props.value).toBe("5001");
	const manual = mounted.root
		.findAll((node) => node.type === "button")
		.find((node) => nodeText(node) === "Enter address manually");
	expect(manual).toBeDefined();
	act(() => manual?.props.onClick());
	expect(input("device-name").props.value).toBe("");
	expect(input("device-ip").props.value).toBe("");
	expect(input("device-port").props.value).toBe("9443");
	expect(input("device-scheme").props.value).toBe("https");
	expect(profile("generic").props.checked).toBe(true);
	expect(sessionRequestMock).not.toHaveBeenCalled();
	act(() => mounted.unmount());
});

it("navigation.csv line 10 Cancel calls the parent navigation callback", () => {
	const onCancel = vi.fn();
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={onCancel}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const cancel = mounted.root
		.findAll((node) => node.type === "button")
		.find((node) => nodeText(node) === "Cancel");
	expect(cancel).toBeDefined();
	act(() => cancel?.props.onClick());
	expect(onCancel).toHaveBeenCalledOnce();
	act(() => mounted.unmount());
});

it.each([
	{ line: 9, domain: true, destination: "Choose a hostname", requests: 0 },
	{ line: 9, domain: false, destination: "Review setup", requests: 1 },
])("navigation.csv line $line continues to $destination when domain is $domain", async ({
	domain,
	destination,
	requests,
}) => {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={domain ? inventory : { ...inventory, domain: undefined }}
				sample={false}
				resume={{
					key: `continue-${domain}`,
					values: device,
					profile: "generic",
					step: "device",
				}}
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const continueButton = mounted.root
		.findAll((node) => node.type === "button")
		.find((node) => nodeText(node) === "Continue");
	expect(continueButton).toBeDefined();
	expect(continueButton?.props.type).toBe("submit");
	await act(async () =>
		mounted.root.findByType("form").props.onSubmit({
			preventDefault() {},
			stopPropagation() {},
		}),
	);
	expect(nodeText(mounted.root)).toContain(destination);
	expect(sessionRequestMock).toHaveBeenCalledTimes(requests);
	act(() => mounted.unmount());
});

it.each([
	{
		line: 6,
		name: "UGREEN",
		product: "UGREEN DXP8800",
		port: "9443",
		role: "Kind not known",
		destination: "Review setup",
		excluded: "Synology setup",
		submit: "Approve and save device",
	},
	{
		line: 7,
		name: "Synology",
		product: "Synology DS920+",
		port: "5001",
		role: "Synology NAS",
		destination: "Synology setup",
		excluded: "Review setup",
		submit: "Add device",
	},
])("navigation.csv line $line opens $destination for the selected saved device", async ({
	name,
	product,
	port,
	role,
	destination,
	excluded,
	submit,
}) => {
	const onSaved = vi.fn(async () => {});
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample={false}
				scan={{
					...scanView,
					devices: [
						{
							ip: "192.0.2.60",
							seenAt: "2026-01-02T03:01:03.000Z",
							knownAs: name,
							ownName: true,
							says: { kind: "NAS", product },
						},
					],
				}}
				onSaved={onSaved}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const result = () =>
		mounted.root
			.findAll((node) => node.type === "button")
			.find((node) => nodeText(node).includes("192.0.2.60"));
	expect(result()).toBeDefined();
	await act(async () => result()?.props.onClick());
	const text = nodeText(mounted.root);
	expect(text).toContain(destination);
	expect(text).not.toContain(excluded);
	expect(text).toContain(`https://192.0.2.60:${port}`);
	expect(text).toContain(role);
	expect(
		mounted.root
			.findAll((node) => node.type === "button")
			.some((node) => nodeText(node) === submit),
	).toBe(true);
	expect(
		mounted.root.findAll(
			(node) => node.type === "input" && node.props.id === "device-label",
		),
	).toHaveLength(0);

	if (destination === "Synology setup") {
		expect(text).toContain(
			"Adding the device does not pair, contact or monitor it.",
		);
		const back = mounted.root
			.findAll((node) => node.type === "button")
			.find((node) => nodeText(node) === "Back");
		await act(async () => back?.props.onClick());
		expect(nodeText(mounted.root)).toContain("Device details");
		const provenance = mounted.root.findByProps({
			id: "device-scan-provenance",
		});
		expect(nodeText(provenance)).toContain(
			"HTTPS 5001 · Synology DSM defaults, not reported by the scan",
		);
		expect(nodeText(provenance)).not.toContain("HTTPS 9443");
		await act(async () => result()?.props.onClick());
		await act(async () =>
			mounted.root.findByType("form").props.onSubmit({
				preventDefault() {},
				stopPropagation() {},
			}),
		);
		expect(onSaved).toHaveBeenCalledWith(
			expect.objectContaining({ name: "Synology", role: "Synology NAS" }),
		);
		expect(
			mounted.root.findAll(
				(node) => node.props["data-device-receipt"] !== undefined,
			),
		).toHaveLength(1);
		expect(nodeText(mounted.root)).toContain("View device");
	}
	act(() => mounted.unmount());
});

it("fills editable values and shows their provenance without any network call", () => {
	const fetchSpy = vi.fn();
	vi.stubGlobal("fetch", fetchSpy);
	try {
		let tree: ReactTestRenderer | undefined;
		act(() => {
			tree = create(
				<AddDevice
					inventory={inventory}
					sample={false}
					scan={{
						...scanView,
						devices: [
							{
								ip: "192.0.2.60",
								seenAt: "2026-01-02T03:01:03.000Z",
								knownAs: "B",
								ownName: true,
								says: { kind: "NAS", product: "Example NAS" },
							},
						],
					}}
					onSaved={async () => {}}
					onView={() => {}}
					onOverview={() => {}}
					onCancel={() => {}}
					onUnauthorized={() => {}}
				/>,
			);
		});
		if (!tree) throw new Error("Add Device did not mount");
		const mounted = tree;
		const result = mounted.root
			.findAll((node) => node.type === "button")
			.find((node) => nodeText(node).includes("192.0.2.60"));
		expect(result).toBeDefined();
		act(() => result?.props.onClick());
		const input = (id: string) =>
			mounted.root.findAll(
				(node) => node.type === "input" && node.props.id === id,
			)[0];
		expect(input("device-name").props.value).toBe("B");
		expect(input("device-ip").props.value).toBe("192.0.2.60");
		expect(input("device-ip").props.readOnly).toBe(false);
		expect(input("device-port").props.value).toBe("9443");
		const provenance = mounted.root.findAll(
			(node) => node.props.id === "device-scan-provenance",
		)[0];
		expect(nodeText(provenance)).toContain(
			"Name reported by the device; not confirmed",
		);
		expect(nodeText(provenance)).toContain("192.0.2.60 · Saved scan result");
		expect(nodeText(provenance)).toContain("Likely type");
		expect(nodeText(provenance)).toContain(
			"Generic defaults, not reported by the scan",
		);
		act(() =>
			input("device-name").props.onChange({ target: { value: "Edited NAS" } }),
		);
		expect(input("device-name").props.value).toBe("Edited NAS");
		expect(fetchSpy).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
	}
});

it("links field errors only while they exist, including hostname status", async () => {
	const props = {
		inventory,
		onSaved: async () => {},
		onView: () => {},
		onOverview: () => {},
		onCancel: () => {},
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

it("navigation.csv line 38 advances an available suggested name and keeps a 44px target", async () => {
	const providers = [syntheticDnsProvider()];
	const props = {
		inventory,
		sample: false,
		providers,
		scan: scanView,
		resume: {
			key: "synthetic-name-list",
			values: { ...device, label: "nas" },
			profile: "generic" as const,
			step: "hostname" as const,
		},
		onSaved: async () => {},
		onView: () => {},
		onOverview: () => {},
		onCancel: () => {},
		onUnauthorized: () => {},
	};
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(<AddDevice {...props} />);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const suggestions = mounted.root.findAll(
		(node) => node.props["data-hostname-suggestion"] !== undefined,
	);
	expect(
		suggestions.map((node) => [
			node.props["data-hostname-suggestion"],
			node.props["data-hostname-state"],
		]),
	).toEqual([
		["nas", "taken"],
		["ugreen-dxp8800-plus", "available"],
		["ugreen-dxp8800-plus-2", "available"],
		["ugreen-dxp8800-plus-3", "available"],
	]);
	expect(nodeText(mounted.root)).toContain("Already in use");
	expect(nodeText(mounted.root)).toContain("Available");
	for (const suggestion of suggestions)
		expect(suggestion.props.className).toContain("min-h-11");
	await act(async () => suggestions[1]?.props.onClick());
	expect(nodeText(mounted.root)).toContain("Review setup");
	expect(
		mounted.root.findAll(
			(node) => node.type === "input" && node.props.id === "device-label",
		),
	).toHaveLength(0);
	act(() => mounted.unmount());

	const sample = renderToStaticMarkup(
		<AddDevice
			{...props}
			sample
			resume={{ ...props.resume, step: "device" }}
		/>,
	);
	expect(sample).not.toContain("data-saved-scan-summary");
	expect(sample).not.toContain("data-hostname-suggestion");
	const sampleHostname = renderToStaticMarkup(<AddDevice {...props} sample />);
	expect(sampleHostname).not.toContain("data-hostname-suggestion");
});

it("navigation.csv line 44 applies a DNS-free alternative and advances in one action", async () => {
	const providers = [
		syntheticDnsProvider({
			items: [
				{
					id: "record:A:backup.lab.example:192.0.2.99",
					name: "backup.lab.example",
					kind: "dns",
					status: "active",
					detail: "192.0.2.99",
					labels: { type: "A" },
				},
			],
		}),
	];
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample={false}
				providers={providers}
				resume={{
					key: "synthetic-dns",
					values: device,
					profile: "generic",
					step: "hostname",
				}}
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const button = mounted.root.findAll(
		(node) =>
			node.type === "button" && node.props.id === "device-suggestion-button",
	)[0];
	expect(button).toBeDefined();
	await act(async () => button.props.onClick());
	expect(nodeText(mounted.root)).toContain("Review setup");
	expect(
		mounted.root.findAll(
			(node) =>
				node.type === "button" && node.props.id === "device-suggestion-button",
		),
	).toHaveLength(0);
});

it("navigation.csv line 45 clears a conflict and advances by IP in one action", async () => {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample={false}
				providers={[syntheticDnsProvider()]}
				resume={{
					key: "synthetic-ip-only",
					values: { ...device, label: "nas" },
					profile: "generic",
					step: "hostname",
				}}
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const button = mounted.root
		.findAll((node) => node.type === "button")
		.find((node) => nodeText(node) === "Connect by IP only");
	expect(button).toBeDefined();
	await act(async () => button?.props.onClick());
	const text = nodeText(mounted.root);
	expect(text).toContain("Review setup");
	expect(text).toContain("Skipped · IP only");
	expect(
		mounted.root.findAll(
			(node) => node.type === "input" && node.props.id === "device-label",
		),
	).toHaveLength(0);
});

it("keeps scan and hostname planning single-flight and approves the reviewed plan", async () => {
	const firstJob = {
		id: "018f2f51-7cc6-7f20-8f84-2c6c8e5a7b0d",
		planHash: "a".repeat(64),
		status: "pending",
	};
	const secondJob = {
		id: "018f2f52-7cc6-7f20-8f84-2c6c8e5a7b0d",
		planHash: "b".repeat(64),
		status: "pending",
	};
	let resolveFirst!: (value: unknown) => void;
	let resolveSecond!: (value: unknown) => void;
	const first = new Promise((resolve) => {
		resolveFirst = resolve;
	});
	const second = new Promise((resolve) => {
		resolveSecond = resolve;
	});
	sessionRequestMock.mockReset();
	sessionRequestMock
		.mockImplementationOnce(() => first)
		.mockImplementationOnce(() => second)
		.mockImplementation(
			async (
				_path: string,
				command: { approve: string; planHash: string },
			) => ({
				job: {
					id: command.approve,
					planHash: command.planHash,
					status: "succeeded",
				},
			}),
		);
	const onSaved = vi.fn(async () => {});
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample={false}
				providers={[syntheticDnsProvider()]}
				scan={{
					...scanView,
					devices: [
						{
							ip: "192.0.2.60",
							seenAt: "2026-01-02T03:01:03.000Z",
							knownAs: "Synology",
							ownName: true,
							says: { kind: "NAS", product: "Synology DS920+" },
						},
					],
				}}
				resume={{
					key: "single-flight",
					values: { ...device, label: "nas" },
					profile: "generic",
					step: "hostname",
				}}
				onSaved={onSaved}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const mounted = tree;
	const button = (label: string) =>
		mounted.root
			.findAll((node) => node.type === "button")
			.find((node) => nodeText(node) === label);
	const ipOnly = button("Connect by IP only");
	expect(ipOnly).toBeDefined();
	act(() => {
		ipOnly?.props.onClick();
		ipOnly?.props.onClick();
	});
	expect(sessionRequestMock).toHaveBeenCalledTimes(1);
	expect(sessionRequestMock).toHaveBeenLastCalledWith("/api/actions", {
		action: "kb_add_device",
		input: expect.objectContaining({ ip: "192.0.2.60", adminPort: 9443 }),
	});
	expect(mounted.root.findByType("form").props["aria-busy"]).toBe(true);
	expect(mounted.root.findByType("fieldset").props.disabled).toBe(true);
	const waitingBack = button("Back");
	expect(waitingBack).toBeDefined();
	expect(button("Connect by IP only")).toBeUndefined();
	expect(button("Continue by IP only")).toBeDefined();
	expect(sessionRequestMock).toHaveBeenCalledTimes(1);

	act(() => waitingBack?.props.onClick());
	const scanResult = () =>
		mounted.root
			.findAll((node) => node.type === "button")
			.find((node) => nodeText(node).includes("192.0.2.60"));
	const selected = scanResult();
	expect(selected?.props.disabled).toBe(false);
	act(() => selected?.props.onClick());
	expect(sessionRequestMock).toHaveBeenCalledTimes(2);
	expect(scanResult()?.props.disabled).toBe(true);
	act(() => scanResult()?.props.onClick());
	expect(sessionRequestMock).toHaveBeenCalledTimes(2);
	const change = (id: string, value: string) =>
		mounted.root.findByProps({ id }).props.onChange({ target: { value } });
	act(() => {
		change("device-name", "Edited after planning");
		change("device-ip", "192.0.2.62");
		change("device-port", "9443");
	});

	await act(async () => {
		resolveSecond({ job: secondJob });
		await second;
	});
	expect(nodeText(mounted.root)).toContain("Synology setup");
	expect(nodeText(mounted.root)).toContain("https://192.0.2.60:5001");
	expect(nodeText(mounted.root)).not.toContain("Edited after planning");
	await act(async () => {
		resolveFirst({ job: firstJob });
		await first;
	});
	expect(nodeText(mounted.root)).toContain("Synology setup");
	expect(nodeText(mounted.root)).toContain("https://192.0.2.60:5001");
	expect(sessionRequestMock).toHaveBeenCalledTimes(2);

	await act(async () =>
		mounted.root.findByType("form").props.onSubmit({
			preventDefault() {},
			stopPropagation() {},
		}),
	);
	expect(sessionRequestMock).toHaveBeenCalledTimes(3);
	expect(sessionRequestMock).toHaveBeenLastCalledWith("/api/actions", {
		approve: secondJob.id,
		planHash: secondJob.planHash,
	});
	expect(onSaved).toHaveBeenCalledWith(
		expect.objectContaining({
			name: "Synology",
			ip: "192.0.2.60",
			url: "https://192.0.2.60:5001",
			role: "Synology NAS",
		}),
	);
	const receipt = nodeText(mounted.root);
	expect(receipt).toContain("https://192.0.2.60:5001");
	expect(receipt).toContain("Job 018f2f52");
	expect(receipt).not.toContain("Job 018f2f51");
	expect(receipt).not.toContain("192.0.2.62:9443");
	act(() => mounted.unmount());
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

it("offers distinct device categories and keeps the selected role through review", () => {
	const html = renderToStaticMarkup(
		<AddDevice
			inventory={inventory}
			sample={false}
			onSaved={async () => {}}
			onView={() => {}}
			onOverview={() => {}}
			onCancel={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(html).toContain("Device type");
	expect(html).toContain('checked="" value="generic"');
	expect(html).not.toContain('checked="" value="synology"');
	expect(html).toContain("Synology DSM");
	for (const [profile, role, category] of [
		["host", "Network host", "Network host"],
		["storage", "Storage appliance", "Storage appliance"],
		["synology", "Synology NAS", "Storage appliance"],
		["network", "Network appliance", "Network appliance"],
		["peripheral", "Peripheral", "Peripheral"],
		["bridge", "Smart-home bridge", "Smart-home bridge"],
		["homebridge", "Homebridge", "Smart-home bridge"],
	] as const) {
		expect(html).toContain(`value="${profile}"`);
		expect(previewOnboarding(inventory, device, { profile }).kb.role).toBe(
			role,
		);
		expect(deviceCategory(role)).toBe(category);
	}
	for (const [role, category] of [
		["Synology router", "Network appliance"],
		["DSM", "Storage appliance"],
		["UGREEN NAS", "Storage appliance"],
		["Non-Synology NAS", "Storage appliance"],
		["Not a Synology NAS", "Other or unknown"],
		["not_a_UGREEN-NAS", "Other or unknown"],
		["Not an Unraid NAS", "Other or unknown"],
		["Not a TrueNAS NAS", "Other or unknown"],
		["Storage network", "Other or unknown"],
		["NAS network", "Other or unknown"],
		["Not a NAS, Synology", "Other or unknown"],
		["Homebridge on NAS", "Smart-home bridge"],
	])
		expect([role, deviceCategory(role)]).toEqual([role, category]);
	expect(html).toContain('value="9443"');
	expect(html).toContain('id="device-ip"');
});

const liveProps = {
	inventory: {},
	sample: false,
	onSaved: async () => {},
	onView: () => {},
	onOverview: () => {},
	onCancel: () => {},
	onUnauthorized: () => {},
};

it("filters read-only discoveries and fills the form without starting any plan", async () => {
	const cidr = "192.168.3.0/24";
	sessionRequestMock
		.mockResolvedValueOnce({ approvedRanges: [{ cidr, kind: "lan" }] })
		.mockResolvedValueOnce({
			partial: false,
			devices: [
				{ ip: "192.168.3.10", knownAs: "Desk", says: { kind: "Printer" } },
				{
					ip: "192.168.3.11",
					knownAs: "Gate",
					says: { kind: "Router or access point" },
				},
			],
		});
	let tree!: ReactTestRenderer;
	const focus = vi.fn();
	act(() => {
		tree = create(
			<StrictMode>
				<AddDevice {...liveProps} />
			</StrictMode>,
			{
				createNodeMock: (element) =>
					element.type === "section" || element.type === "h3"
						? { focus, closest: () => null }
						: null,
			},
		);
	});
	expect(focus).not.toHaveBeenCalled();
	const button = (text: string) =>
		tree.root.find(
			(node) => node.type === "button" && nodeText(node).includes(text),
		);
	const choose = (label: string, value: string) =>
		act(() =>
			tree.root
				.findByProps({ "aria-label": label })
				.props.onChange({ target: { value } }),
		);
	await act(async () => button("Show approved LANs").props.onClick());
	await act(async () => button(cidr).props.onClick());
	expect(nodeText(button("Gate"))).toContain("Confidence");
	choose("Device category · LAN scan results", "Peripheral");
	expect(nodeText(tree.root)).not.toContain("Gate");
	choose("Device role · LAN scan results", "Printer");
	choose("Search LAN scan results", "nothing");
	expect(nodeText(tree.root)).toContain("No scan results match");
	choose("Search LAN scan results", " DESk ");
	await act(async () => button("Desk").props.onClick());
	expect(focus).toHaveBeenCalledOnce();
	expect(tree.root.findByProps({ id: "device-ip" }).props.value).toBe(
		"192.168.3.10",
	);
	expect(nodeText(tree.root)).toContain("LAN scan result");
	await act(async () => button("Enter address manually").props.onClick());
	expect(focus).toHaveBeenCalledTimes(2);
	expect(sessionRequestMock).toHaveBeenCalledTimes(2);
	act(() => tree.unmount());
});

it("checks only an explicit Homebridge TCP endpoint and discards stale evidence", async () => {
	const ip = "192.168.3.22";
	const onUnauthorized = vi.fn();
	let tree!: ReactTestRenderer;
	act(() => {
		tree = create(
			<AddDevice
				{...liveProps}
				initialProfile="homebridge"
				onUnauthorized={onUnauthorized}
			/>,
		);
	});
	const check = () =>
		tree.root.find(
			(node) =>
				node.type === "button" && nodeText(node) === "Check Homebridge port",
		);
	const edit = (id: string, value: string) =>
		act(() =>
			tree.root.findByProps({ id }).props.onChange({ target: { value } }),
		);
	try {
		expect(tree.root.findByProps({ id: "device-port" }).props.value).toBe(
			"8581",
		);
		expect(tree.root.findByProps({ id: "device-scheme" }).props.value).toBe(
			"http",
		);
		edit("device-ip", "203.0.113.1");
		expect(check().props.disabled).toBe(true);
		edit("device-ip", ip);
		act(() => setOnlineStatusForTests(false));
		expect(check().props.disabled).toBe(true);
		act(() => setOnlineStatusForTests(true));
		expect(sessionRequestMock).not.toHaveBeenCalled();
		for (const [result, message] of [
			["refused", "Connection refused"],
			["timeout", "Connection timed out"],
			["bad", "Could not check"],
			["open", "The port answered"],
		]) {
			sessionRequestMock.mockResolvedValueOnce({ result });
			await act(async () => check().props.onClick());
			expect(nodeText(tree.root)).toContain(message);
			expect(sessionRequestMock.mock.calls.at(-1)?.slice(0, 2)).toEqual([
				"/api/ai/settings?agent",
				{ op: "check-bridge", ip, port: 8581 },
			]);
		}
		expect(nodeText(tree.root)).toContain("remain unverified");
		edit("device-port", "65536");
		expect(check().props.disabled).toBe(true);
		expect(nodeText(tree.root)).not.toContain("The port answered");
		edit("device-port", "8443");
		sessionRequestMock.mockRejectedValueOnce(
			new Response(null, { status: 409 }),
		);
		await act(async () => check().props.onClick());
		expect(nodeText(tree.root)).toContain("Check blocked");
		edit("device-ip", "192.168.3.23");
		expect(nodeText(tree.root)).not.toContain("Check blocked");
		sessionRequestMock.mockRejectedValueOnce(
			new Response(null, { status: 403 }),
		);
		await act(async () => check().props.onClick());
		expect(nodeText(tree.root)).toContain("Only an administrator can");
		sessionRequestMock.mockRejectedValueOnce(
			new Response(
				JSON.stringify({
					error: "Too many actions in a minute. Wait a moment, then try again.",
				}),
				{
					status: 429,
					headers: {
						"Content-Type": "application/json",
						"Retry-After": "42",
					},
				},
			),
		);
		await act(async () => check().props.onClick());
		expect(nodeText(tree.root)).toContain(
			"Too many actions in a minute. Wait a moment, then try again. Retry after 42s.",
		);
		expect(nodeText(tree.root)).not.toContain("Could not check the port");
		sessionRequestMock.mockRejectedValueOnce(
			new Response(JSON.stringify({ error: "Slow down for a moment." }), {
				status: 429,
				headers: { "Content-Type": "application/json" },
			}),
		);
		await act(async () => check().props.onClick());
		expect(nodeText(tree.root)).toContain("Slow down for a moment.");
		expect(nodeText(tree.root)).not.toContain("Retry after");
		sessionRequestMock.mockRejectedValueOnce(
			new Response(null, { status: 401 }),
		);
		await act(async () => check().props.onClick());
		expect(onUnauthorized).toHaveBeenCalledOnce();
	} finally {
		act(() => tree.unmount());
		setOnlineStatusForTests(undefined);
	}
	const sample = renderToStaticMarkup(
		<AddDevice {...liveProps} sample initialProfile="homebridge" />,
	);
	expect(sample).not.toMatch(/Check Homebridge port|Show approved LANs/);
});

it("saves a reviewed bridge without checking a NAS previously at its address", async () => {
	const onCheck = vi.fn();
	const onSaved = vi.fn();
	let tree!: ReactTestRenderer;
	act(() => {
		tree = create(
			<AddDevice
				{...liveProps}
				initialProfile="homebridge"
				providers={[dsm]}
				onCheck={onCheck}
				onSaved={onSaved}
			/>,
		);
	});
	const submit = () =>
		act(async () =>
			tree.root.findByType("form").props.onSubmit({
				preventDefault() {},
				stopPropagation() {},
			}),
		);
	act(() => {
		tree.root
			.findByProps({ id: "device-name" })
			.props.onChange({ target: { value: "Lights" } });
		tree.root
			.findByProps({ id: "device-ip" })
			.props.onChange({ target: { value: "192.0.2.61" } });
	});
	await submit();
	expect(sessionRequestMock.mock.calls[0][1]).toMatchObject({
		action: "kb_add_device",
		input: { role: "Homebridge", adminPort: 8581, adminScheme: "http" },
	});
	expect(nodeText(tree.root)).toContain("Smart-home bridge");
	expect(onSaved).not.toHaveBeenCalled();
	await submit();
	expect(onSaved).toHaveBeenCalledWith(
		expect.objectContaining({ role: "Homebridge", status: "unverified" }),
	);
	expect(onCheck).not.toHaveBeenCalled();
	expect(sessionRequestMock).toHaveBeenCalledTimes(2);
	act(() => tree.unmount());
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
			onOverview={() => {}}
			onCancel={() => {}}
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
			onOverview={() => {}}
			onCancel={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(tailscaleHtml).toContain('id="device-suggestion"');
	expect(tailscaleHtml).toContain('value="Archive NAS"');
	expect(tailscaleHtml).toContain('checked="" value="synology"');
	expect(tailscaleHtml).toContain('value="5001"');
	expect(tailscaleHtml).toContain('name="ip" value=""');
});
