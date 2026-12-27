import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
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
			items: [
				{
					id: "nas:freshness",
					name: "Export",
					kind: "device",
					status: "Normal",
					labels: { exported: verifiedAt },
				},
			],
			...reading,
		},
	}),
});
const states = (
	receipt: DeviceReceipt,
	providers: Provider[] | undefined = [],
	sample = false,
) =>
	Object.fromEntries(
		receiptLines({ receipt, providers, sample }).map((line) => [
			line.id,
			line.state,
		]),
	);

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
	const lines = receiptLines({ receipt: router, providers: [], sample: false });
	expect(receiptSettled(lines)).toBe(true);
	expect(receiptSettled(receiptLines({ receipt: saved, sample: false }))).toBe(
		false,
	);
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
	for (const line of receiptLines({ receipt: done, sample: false }))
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

it("takes monitoring only from a NAS connection at this address", () => {
	expect(states(saved, [nas()]).monitoring).toBe("open");
	expect(states(saved, [nas({ ok: false })]).monitoring).toBe("failed");
	expect(
		receiptLines({ receipt: saved, providers: [nas({})], sample: false }),
	).toContainEqual({
		id: "monitoring",
		title: "Monitoring",
		state: "done",
		detail: "Backup DSM reports this device",
		at: verifiedAt,
	});
	// A check that only found an old export is not monitoring.
	const old = nas({ checkedAt: "2026-02-02T03:05:00Z" });
	expect(
		receiptLines({ receipt: saved, providers: [old], sample: false }).at(-1),
	).toMatchObject({
		state: "failed",
		detail: expect.stringContaining("Stale"),
	});
	const elsewhere = { ...nas({}), baseUrl: "https://192.0.2.61:5001" };
	expect(states(saved, [elsewhere]).monitoring).toBe("open");
	// A named connection counts by the address it is pinned to.
	const named = {
		...nas({ ok: false }),
		baseUrl: "https://nas.lab.example",
		address: "192.0.2.60",
	};
	expect(states(saved, [named]).monitoring).toBe("failed");
	expect(states(saved, undefined).monitoring).toBe("open");
});

it("marks every sample part as an example or not wanted", () => {
	expect(new Set(Object.values(states(saved, [], true)))).toEqual(
		new Set(["example", "skipped"]),
	);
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
				inventory={inventory}
				sample={false}
				providers={[]}
				onSaved={async () => {}}
				onView={() => {}}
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
