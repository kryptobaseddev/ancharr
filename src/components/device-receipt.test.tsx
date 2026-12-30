import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { AddDevice, type DeviceFormState } from "./add-device";
import { dxp8800Inventory as inventory } from "./add-device.fixture";
import {
	type DeviceReceipt,
	receiptLines,
	receiptSettled,
	recordRoute,
	recordTag,
} from "./device-receipt";
import type { RouteJob, RoutePreview } from "./route-setup-plan";
import type { TagNasJob, TagNasPreview } from "./tailscale-tagging-validation";

vi.mock("#/lib/owner-request", () => ({
	sessionRequest: async () => ({
		job: {
			id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0d",
			planHash: "e".repeat(64),
			status: "pending",
		},
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const verifiedAt = "2026-01-02T03:05:00Z";
const host = {
	id: "backup",
	name: "Backup NAS",
	role: "Synology NAS",
	ip: "192.0.2.60",
	url: "https://192.0.2.60:5001",
};
const saved: DeviceReceipt = {
	key: "blank",
	host,
	at: "2026-01-02T03:00:00Z",
	job: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0a",
	label: "backup",
};
const preview: RoutePreview = {
	input: {
		targetType: "host",
		targetId: "backup",
		label: "backup",
		dnsProviderId: "dns",
		proxy: { providerId: "npm", accessListId: 1, certificateId: 2 },
	},
	fqdn: "backup.lab.example",
	recordIp: "192.0.2.10",
	upstream: "https://192.0.2.60:5001",
	zone: "lab.example",
	dns: "create",
	proxy: "create",
	canApply: true,
	revision: "a".repeat(64),
};
const job = (
	outcome: "succeeded" | "failed" | "unverified",
	at: string | undefined = verifiedAt,
): RouteJob => ({
	id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0b",
	planHash: "b".repeat(64),
	status: outcome,
	result: {
		targetType: "host",
		targetId: "backup",
		fqdn: preview.fqdn,
		recordIp: preview.recordIp,
		upstream: preview.upstream,
		zone: preview.zone,
		dns: "create",
		proxy: "create",
		outcome,
		guidance: "",
		kbRecorded: outcome === "succeeded",
		verifiedAt: at,
	},
	steps: [],
});
const tagPreview: TagNasPreview = {
	input: { providerId: "ts", hostId: "backup", nodeId: "node1" },
	host,
	node: {
		nodeId: "node1",
		name: "backup-node",
		hostname: "backup",
		os: "linux",
		addresses: ["100.64.0.1"],
		user: "owner@example.test",
		authorized: true,
		isExternal: false,
		keyExpiryDisabled: false,
		expires: null,
		lastSeen: null,
	},
	tag: "tag:nas",
	confirmName: "backup-node",
	effects: [],
	canApply: true,
	revision: "c".repeat(64),
};
const tagged: TagNasJob = {
	id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0c",
	action: "tag_tailscale_nas",
	target: "tailscale-node:node1",
	input: {},
	planHash: "d".repeat(64),
	status: "succeeded",
	result: {
		providerId: "ts",
		hostId: "backup",
		nodeId: "node1",
		nodeName: "backup-node",
		previousUser: "owner@example.test",
		tag: "tag:nas",
		outcome: "succeeded",
		guidance: "",
		verifiedAt,
	},
	steps: [
		{ name: "tailscale.readback", status: "tagged" },
		{ name: "verify", status: "succeeded" },
	],
};
const drive = (name: string, type: string, status: string): ReadingItem => ({
	id: name,
	name,
	kind: "drive",
	status,
	labels: { type, exported: verifiedAt },
});
const nas = (reading?: Partial<Provider["reading"]>): Provider => ({
	id: "dsm",
	driver: "synology",
	name: "Backup DSM",
	baseUrl: "https://192.0.2.60:5001",
	updatedAt: "2026-01-02T03:00:00Z",
	schedule: { intervalMinutes: 15, nextAt: verifiedAt, failures: 0 },
	...(reading && {
		reading: {
			ok: true,
			checkedAt: verifiedAt,
			detail: "",
			items: [drive("d1", "drive", "Normal"), drive("v1", "volume", "Normal")],
			...reading,
		},
	}),
});
const linesOf = (
	receipt: DeviceReceipt,
	providers: Provider[] | undefined = [],
	sample = false,
) =>
	receiptLines({
		receipt,
		host: receipt.host,
		providers,
		sample,
		now: Date.parse(verifiedAt),
	});
const states = (...args: Parameters<typeof linesOf>) =>
	Object.fromEntries(linesOf(...args).map(({ id, state }) => [id, state]));

it("shows an asked-for name as still to do and an address-only device as not wanted", () => {
	expect(states(saved)).toEqual({
		saved: "done",
		address: "open",
		https: "open",
		tag: "skipped",
		monitoring: "open",
	});
	expect(states({ ...saved, label: "" })).toMatchObject({
		address: "skipped",
		https: "skipped",
	});
	const router = { ...saved, label: "", host: { ...host, role: "Router" } };
	expect(receiptSettled(linesOf(router))).toBe(true);
	expect(receiptSettled(linesOf(saved))).toBe(false);
});

it("reads done only with the server's own read-back and time", () => {
	const done = recordTag(
		recordRoute(saved, preview, job("succeeded")),
		tagPreview,
		tagged,
	);
	expect(states(done)).toMatchObject({
		address: "done",
		https: "done",
		tag: "done",
	});
	for (const line of linesOf(done))
		if (line.state === "done") expect(line.at).toBeTruthy();
	for (const outcome of [
		job("succeeded", ""),
		job("unverified"),
		{ ...job("succeeded"), status: "failed" as const },
		"The server rejected approval.",
	])
		expect(states(recordRoute(saved, preview, outcome))).toMatchObject({
			address: "failed",
			https: "failed",
		});
	// Approved, and the answer has not come: neither done nor failed, and never "ready".
	const waiting = recordRoute({ ...saved, label: "" }, preview, undefined);
	expect(states(waiting)).toMatchObject({ address: "open", https: "open" });
	expect(states(recordRoute(waiting, preview, job("succeeded")))).toMatchObject(
		{ address: "done", https: "done" },
	);
	// The saved line needs the server's time and the device in the inventory.
	expect(states({ ...saved, at: undefined }).saved).toBe("open");
	const gone = { receipt: saved, host: undefined, sample: false };
	expect(receiptLines(gone)[0]?.state).toBe("open");
	const { proxy: _, ...input } = preview.input;
	expect(
		states(recordRoute(saved, { ...preview, input }, job("succeeded"))),
	).toMatchObject({ address: "done", https: "skipped" });
});

it("keeps finished parts when another part or a later attempt fails", () => {
	const routed = recordRoute(saved, preview, job("succeeded"));
	const failedTag = recordTag(routed, tagPreview, "Outcome unknown.");
	expect(states(failedTag)).toMatchObject({
		saved: "done",
		address: "done",
		https: "done",
		tag: "failed",
	});
	expect(states(recordRoute(failedTag, preview, "Rejected."))).toMatchObject({
		address: "done",
		https: "done",
	});
	expect(states(recordTag(failedTag, tagPreview, tagged)).tag).toBe("done");
	// What was tried stays visible when no name is wanted after all.
	const refused = recordRoute(saved, preview, "Rejected.");
	expect(states({ ...refused, label: "" })).toMatchObject({
		address: "failed",
		https: "failed",
	});
	// HTTPS is added to the name that was confirmed.
	const renamed = {
		...preview,
		fqdn: "nas1.lab.example",
		input: { ...preview.input, label: "nas1" },
	};
	const result = { ...job("succeeded") };
	if (result.result) result.result = { ...result.result, fqdn: renamed.fqdn };
	expect(recordRoute(saved, renamed, result).label).toBe("nas1");
	expect(recordRoute(saved, renamed, "Rejected.").label).toBe("backup");
	// Another device's result never lands on this receipt.
	const other = { ...preview, input: { ...preview.input, targetId: "nas" } };
	expect(recordRoute(saved, other, job("succeeded"))).toBe(saved);
	expect(
		recordTag(
			saved,
			{ ...tagPreview, input: { ...tagPreview.input, hostId: "nas" } },
			tagged,
		),
	).toBe(saved);
});

it("takes monitoring only from a good, recent NAS reading at this address", () => {
	const last = (...providers: Provider[]) => linesOf(saved, providers).at(-1);
	expect(last(nas({}))).toEqual({
		id: "monitoring",
		title: "Monitoring",
		state: "done",
		detail: "Backup DSM: 1 disk and 1 storage area read",
		at: verifiedAt,
	});
	expect(last(nas())?.state).toBe("open");
	expect(last(nas({ ok: false }))?.state).toBe("failed");
	// One good connection never hides a bad one.
	expect(last(nas({}), nas({ ok: false }))?.state).toBe("failed");
	// Read well, but something is wrong with the storage: never "ready".
	const degraded = nas({ items: [drive("v1", "volume", "Degraded")] });
	expect(last(degraded)).toMatchObject({
		state: "attention",
		detail: "Backup DSM: v1 Degraded",
	});
	for (const status of ["Unknown", "Not initialized"])
		expect(last(nas({ items: [drive("v1", "volume", status)] }))?.state).toBe(
			"attention",
		);
	expect(receiptSettled(linesOf({ ...saved, label: "" }, [degraded]))).toBe(
		false,
	);
	// An old export, and an old check.
	const later = "2026-02-02T03:05:00Z";
	expect(
		receiptLines({
			receipt: saved,
			host,
			providers: [nas({ checkedAt: later })],
			sample: false,
			now: Date.parse(later),
		}).at(-1),
	).toMatchObject({
		state: "failed",
		detail: expect.stringContaining("Stale"),
	});
	expect(
		receiptLines({
			receipt: saved,
			host,
			providers: [nas({})],
			sample: false,
			now: Date.parse(later),
		}).at(-1)?.state,
	).toBe("open");
	expect(last({ ...nas({}), baseUrl: "https://192.0.2.61:5001" })?.state).toBe(
		"open",
	);
	// A name may be pinned to the proxy in front of the NAS, so it matches no device.
	const named = {
		...nas({}),
		baseUrl: "https://nas.lab.example",
		address: "192.0.2.60",
	};
	expect(last(named)?.state).toBe("open");
	expect(receiptLines({ receipt: saved, host, sample: false }).at(-1)).toEqual(
		expect.objectContaining({ state: "open" }),
	);
});

it("marks every sample part as an example or not wanted", () => {
	expect(new Set(Object.values(states(saved, [], true)))).toEqual(
		new Set(["example", "skipped"]),
	);
});

it("does not attach a NAS reading to a dedicated bridge or a non-storage profile", () => {
	for (const role of [
		"Homebridge",
		"Smart-home bridge",
		"Peripheral",
		"Network host",
		"Network appliance",
	]) {
		const device = { ...saved, host: { ...host, role } };
		expect(states(device, [nas({})]).monitoring).toBe("skipped");
		expect(states(device, [], true).monitoring).toBe("skipped");
	}
});

const text = (tree: ReactTestRenderer) => JSON.stringify(tree.toJSON());
const button = (tree: ReactTestRenderer, label: string) =>
	tree.root.find(
		(node) =>
			node.type === "button" &&
			[node.props.children].flat().join("").includes(label),
	);
function mount(props: Partial<Parameters<typeof AddDevice>[0]>) {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={{ ...inventory, hosts: [...(inventory.hosts ?? []), host] }}
				sample={false}
				providers={[]}
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
				{...props}
			/>,
		);
	});
	return tree as ReactTestRenderer;
}

it("starts each part from the receipt with the name that was asked for", () => {
	const onSetupRoute = vi.fn();
	const onTagNas = vi.fn();
	const onConnections = vi.fn();
	const props = { receipt: saved, onSetupRoute, onTagNas, onConnections };
	const tree = mount(props);
	expect(text(tree)).toContain('"saved:done"');
	act(() => button(tree, "Set up private address").props.onClick());
	expect(onSetupRoute).toHaveBeenCalledWith(host, "backup");
	act(() => button(tree, "Tag with Tailscale").props.onClick());
	expect(onTagNas).toHaveBeenCalledWith(host);
	act(() => button(tree, "Connect the NAS").props.onClick());
	expect(onConnections).toHaveBeenCalledWith(undefined);

	// While an approval waits for its answer it cannot be started twice.
	const waiting = mount({
		...props,
		receipt: recordRoute(saved, preview, undefined),
	});
	expect(text(waiting)).toContain('"address:open"');
	expect(text(waiting)).not.toContain("Set up private address");

	const failed = mount({
		...props,
		receipt: recordTag(
			recordRoute(saved, preview, job("succeeded")),
			tagPreview,
			"Outcome unknown.",
		),
	});
	expect(text(failed)).toContain('"address:done"');
	expect(button(failed, "Try the tag again")).toBeTruthy();
	expect(text(failed)).not.toContain("Set up private address");
});

it("says where alerts appear, and shows no such line in the sample", () => {
	const line = "Alerts appear in Ancharr. Push notifications need permission";
	const real = mount({ receipt: saved });
	expect(text(real)).toContain(line);
	expect(
		real.root.findAll(
			({ props }) => props["data-device-receipt"] !== undefined,
		),
	).not.toHaveLength(0);
	expect(text(mount({ receipt: saved, sample: true }))).not.toContain(line);
});

it("returns to Overview alongside device details without changing receipt truth", () => {
	const onView = vi.fn();
	const onOverview = vi.fn();
	const tree = mount({ receipt: saved, onView, onOverview });
	expect(text(tree)).toContain('"saved:done"');
	act(() => button(tree, "Return to overview").props.onClick());
	expect(onOverview).toHaveBeenCalledOnce();
	expect(onView).not.toHaveBeenCalled();
	expect(text(tree)).toContain('"saved:done"');
	act(() => button(tree, "View device").props.onClick());
	expect(onView).toHaveBeenLastCalledWith(host);
});

it("brings the typed form back after Connections", async () => {
	const onConnections = vi.fn();
	const typed: DeviceFormState = {
		key: "blank",
		values: {
			name: "Typed NAS",
			ip: "192.0.2.77",
			port: "5001",
			scheme: "https",
			label: "typed",
		},
		profile: "synology",
		planned: undefined,
		step: "hostname",
	};
	const tree = mount({ resume: typed, onConnections });
	expect(tree.root.findByProps({ id: "device-label" }).props.value).toBe(
		"typed",
	);
	await act(async () => {
		tree.root.findByType("form").props.onSubmit({
			preventDefault() {},
			stopPropagation() {},
		});
	});
	expect(text(tree)).toContain("Review setup");
	act(() => button(tree, "Open Connections").props.onClick());
	expect(onConnections).toHaveBeenCalledWith(typed);
});
