import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import type { HubHost } from "./hub-data";
import {
	TailscaleTagging,
	TailscaleTagOutcome,
	TailscaleTagPlanReview,
	tailscaleTaggingCapabilityQueryKey,
} from "./tailscale-tagging";
import {
	tagNasHostEligible,
	tailscaleNodeChoices,
	tailscaleTagProviders,
} from "./tailscale-tagging-plan";
import {
	parseTagNasApprovalResponse,
	parseTagNasPreviewResponse,
	parseTailscaleTaggingCapability,
	type TagNasJob,
	type TagNasPreview,
	tagNasApprovalCommand,
	tagNasErrorMessage,
	tagNasInputSchema,
	tagNasPendingMatches,
	tagNasPreviewCommand,
	tagNasPreviewMatches,
	tagNasProposalCommand,
	tagNasSelectionSchema,
	tagNasSucceeded,
} from "./tailscale-tagging-validation";

const host: HubHost = {
	id: "nas",
	name: "Media NAS",
	role: "Storage and Docker",
	ip: "192.0.2.42",
	status: "unverified",
};
const provider: Provider = {
	id: "tailscale-saved",
	driver: "tailscale",
	name: "Home Tailscale",
	baseUrl: "https://api.tailscale.com",
	updatedAt: "2026-01-01T00:00:00Z",
	reading: {
		ok: true,
		checkedAt: "2026-01-02T03:04:05Z",
		detail: "Synthetic saved reading",
		items: [
			{
				id: "node:node123",
				name: "media-nas",
				kind: "device",
				status: "online",
				detail: "100.64.0.1 · linux",
			},
			{
				id: "node:other456",
				name: "other-node",
				kind: "device",
				status: "offline",
			},
			{
				id: "node:not-valid!",
				name: "Invalid stable ID",
				kind: "device",
				status: "online",
			},
			{
				id: "container:node999",
				name: "Not a Tailscale node",
				kind: "container",
				status: "running",
			},
		],
	},
};
const preview: TagNasPreview = {
	input: {
		providerId: provider.id,
		hostId: host.id,
		nodeId: "node123",
	},
	host: {
		id: host.id,
		name: host.name,
		ip: host.ip,
		role: host.role,
	},
	node: {
		nodeId: "node123",
		name: "Media NAS exact name",
		hostname: "media-nas",
		os: "linux",
		addresses: ["100.64.0.1", "fd7a::1"],
		user: "owner@example.test",
		tags: [],
		authorized: true,
		isExternal: false,
		keyExpiryDisabled: false,
		expires: "2026-03-01T00:00:00Z",
		lastSeen: "2026-01-02T03:00:00Z",
	},
	tag: "tag:nas",
	confirmName: "Media NAS exact name",
	effects: [
		"Replaces the device's user identity with tag:nas",
		"Ownership moves from owner@example.test to tag owners",
		"Key expiry stays as it is until the device re-authenticates",
		"No ACL, route, DNS or other device change",
		"Tailscale has no conditional write: do not edit this device elsewhere until Ancharr reports the result",
	],
	canApply: true,
	revision: "a".repeat(64),
};
const confirmation = {
	acknowledgeOwnership: true,
	confirmName: preview.confirmName,
};
const pendingJob: TagNasJob = {
	id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0a",
	action: "tag_tailscale_nas",
	target: "tailscale-node:node123",
	input: { ...preview.input, revision: preview.revision, ...confirmation },
	planHash: "b".repeat(64),
	status: "pending",
	result: null,
	steps: [{ name: "preview", status: "pending" }],
};

const successResult: NonNullable<TagNasJob["result"]> = {
	providerId: provider.id,
	hostId: host.id,
	nodeId: "node123",
	nodeName: preview.node.name,
	previousUser: "owner@example.test",
	tag: "tag:nas",
	outcome: "succeeded",
	guidance: "Read-back confirmed exactly tag:nas.",
	verifiedAt: "2026-01-02T03:05:00Z",
};

function successfulJob(): TagNasJob {
	return {
		...pendingJob,
		status: "succeeded",
		result: { ...successResult },
		steps: [
			{ name: "preview", status: "pending" },
			{ name: "approval", status: "approved" },
			{ name: "tailscale.write", status: "accepted" },
			{ name: "tailscale.readback", status: "tagged" },
			{ name: "verify", status: "succeeded" },
		],
	};
}

function render(element: ReactElement, available = true) {
	const client = new QueryClient();
	client.setQueryData(tailscaleTaggingCapabilityQueryKey("owner-1"), available);
	return renderToStaticMarkup(
		<QueryClientProvider client={client}>{element}</QueryClientProvider>,
	);
}

const setupProps = {
	host,
	userId: "owner-1",
	providers: [provider],
	connectionsBusy: false,
	connectionsFailed: false,
	sample: false,
	isAdmin: true,
	onReloadConnections: async () => {},
	onManageConnections: () => {},
	onUnauthorized: () => {},
	onClose: () => {},
};

it("uses the server's recorded NAS eligibility and stable saved node IDs only", () => {
	expect(tagNasHostEligible(host)).toBe(true);
	expect(tagNasHostEligible({ ...host, status: "planned" })).toBe(false);
	expect(tagNasHostEligible({ ...host, role: "Private proxy" })).toBe(false);
	expect(tagNasHostEligible({ ...host, role: "NAS / Compute Node" })).toBe(
		true,
	);
	for (const role of [
		"NAS",
		"Storage",
		"Synology",
		"UGREEN",
		"DSM",
		"TrueNAS",
		"Non-Synology NAS",
	])
		expect([role, tagNasHostEligible({ ...host, role })]).toEqual([role, true]);
	for (const role of [
		"Storage network",
		"nas_network",
		"Storage switch",
		"Synology router",
		"Not a NAS",
		"Not a Synology NAS",
		"Not an Unraid NAS",
		"Not a TrueNAS NAS",
		"Homebridge on NAS",
		"Smart-home bridge",
		"Server",
		"Computer",
		"Mini PC",
		UNKNOWN_KIND,
	])
		expect([role, tagNasHostEligible({ ...host, role })]).toEqual([
			role,
			false,
		]);
	expect(tailscaleTagProviders([provider])).toEqual([provider]);
	expect(
		tailscaleNodeChoices(provider).map((item) => item.id.slice(5)),
	).toEqual(["node123", "other456"]);
	expect(
		tailscaleNodeChoices({
			...provider,
			reading: provider.reading
				? { ...provider.reading, ok: false }
				: undefined,
		}),
	).toEqual([]);
	expect(tailscaleNodeChoices(undefined)).toEqual([]);
});

it("parses server opt-in as available only for an explicit true", () => {
	expect(
		parseTailscaleTaggingCapability({ tailscaleTagging: { available: true } }),
	).toBe(true);
	expect(
		parseTailscaleTaggingCapability({ tailscaleTagging: { available: false } }),
	).toBe(false);
	expect(parseTailscaleTaggingCapability({ actions: [], jobs: [] })).toBe(
		false,
	);
});

it("binds preview, proposal, and approval to exact IDs and reviewed state", () => {
	expect(parseTagNasPreviewResponse({ preview })).toEqual(preview);
	expect(tagNasPreviewCommand(preview.input)).toEqual({
		tailscaleTagPreview: preview.input,
	});
	const proposal = tagNasProposalCommand(preview, {
		acknowledgeOwnership: true,
		confirmName: preview.confirmName,
	});
	expect(proposal).toEqual({
		action: "tag_tailscale_nas",
		input: {
			...preview.input,
			revision: preview.revision,
			acknowledgeOwnership: true,
			confirmName: preview.confirmName,
		},
	});
	expect(tagNasApprovalCommand(pendingJob)).toEqual({
		approve: pendingJob.id,
		planHash: pendingJob.planHash,
	});
	expect(
		tagNasInputSchema.safeParse({
			...preview.input,
			tags: ["tag:nas"],
			url: "https://example.test",
		}).success,
	).toBe(false);
	expect(() =>
		tagNasProposalCommand(preview, {
			acknowledgeOwnership: false,
			confirmName: preview.confirmName,
		}),
	).toThrow();
	expect(() =>
		tagNasProposalCommand(preview, {
			acknowledgeOwnership: true,
			confirmName: "another-node",
		}),
	).toThrow("does not match");
	expect(() =>
		tagNasProposalCommand(
			{ ...preview, canApply: false },
			{ acknowledgeOwnership: true, confirmName: preview.confirmName },
		),
	).toThrow("cannot be applied");
});

it("rejects a mismatched approval receipt and requires exact read-back evidence", () => {
	const receipt = successfulJob();
	expect(parseTagNasApprovalResponse({ job: receipt }, pendingJob)).toEqual(
		receipt,
	);
	expect(tagNasSucceeded(receipt, preview)).toBe(true);
	for (const changed of [
		{ action: "provision_private_route" },
		{ target: "tailscale-node:other456" },
		{ input: { ...(pendingJob.input as object), revision: "c".repeat(64) } },
	])
		expect(() =>
			parseTagNasApprovalResponse(
				{ job: { ...receipt, ...changed } },
				pendingJob,
			),
		).toThrow();
	expect(() =>
		parseTagNasApprovalResponse(
			{ job: { ...receipt, planHash: "c".repeat(64) } },
			pendingJob,
		),
	).toThrow("does not match");
	for (const job of [
		{
			...receipt,
			steps: receipt.steps.map((step) =>
				step.name === "tailscale.readback"
					? { ...step, status: "unknown" }
					: step,
			),
		},
		{
			...receipt,
			steps: receipt.steps.map((step) =>
				step.name === "verify" ? { ...step, status: "unverified" } : step,
			),
		},
		{
			...receipt,
			result: { ...successResult, outcome: "unverified" as const },
		},
		{ ...receipt, result: { ...successResult, nodeName: "other-node" } },
		{ ...receipt, result: { ...successResult, hostId: "router" } },
		{ ...receipt, result: { ...successResult, verifiedAt: "yesterday" } },
		{ ...receipt, result: { ...successResult, verifiedAt: undefined } },
		{ ...receipt, target: "tailscale-node:other456" },
	]) {
		expect(tagNasSucceeded(job, preview)).toBe(false);
	}
});

it("starts with UI consent off and no connection, node, or preview request controls", () => {
	const html = render(<TailscaleTagging {...setupProps} />);
	expect(html).toContain('id="tag-nas-host-context"');
	expect(html).toContain("Media NAS");
	expect(html).toContain('id="tag-nas-consent"');
	expect(html).not.toContain('checked=""');
	expect(html).not.toContain('id="tag-nas-connection"');
	expect(html).not.toContain('id="tag-nas-node"');
	expect(html).not.toContain('id="tag-nas-preview"');
	expect(html).not.toContain('id="tag-nas-identity-ack"');
	expect(html).not.toContain(provider.baseUrl);
	expect(html).toContain("Checking consent sends nothing");
	expect(html).toContain('id="tag-nas-cancel"');
});

it("keeps sample and members out and makes server opt-in off explicit", () => {
	for (const props of [
		{ sample: true, isAdmin: true },
		{ sample: false, isAdmin: false },
	]) {
		const html = render(<TailscaleTagging {...setupProps} {...props} />);
		expect(html).toContain("Administrator access required");
		expect(html).not.toContain('id="tag-nas-consent"');
		expect(html).toContain('id="tag-nas-cancel"');
	}
	const off = render(<TailscaleTagging {...setupProps} />, false);
	expect(off).toContain("Tailscale tagging is off");
	expect(off).toContain("ANCHARR_TAILSCALE_TAGGING=true");
	expect(off).toContain("off by default");
	expect(off).not.toContain('id="tag-nas-preview"');
	expect(off).toContain('id="tag-nas-cancel"');
});

it("reviews the exact tag-only plan before a separate final approval", () => {
	const html = render(
		<TailscaleTagPlanReview
			preview={preview}
			job={pendingJob}
			busy={false}
			onApprove={() => {}}
			onBack={() => {}}
		/>,
	);
	expect(html).toContain('id="tag-nas-plan"');
	// Impact first; identifiers stay available but collapsed.
	const impact = html.indexOf("Identity and access impact");
	const technical = html.indexOf('<details id="tag-nas-technical-details"');
	expect(impact).toBeGreaterThan(-1);
	expect(technical).toBeGreaterThan(impact);
	expect(html).not.toContain("<details open");
	expect(html).toMatch(
		/<summary class="[^"]*min-h-11[^"]*">Technical details<\/summary>/,
	);
	for (const id of [pendingJob.id, pendingJob.planHash, preview.revision])
		expect(html.indexOf(id)).toBeGreaterThan(technical);
	for (const visible of [
		"Media NAS · nas",
		preview.node.name,
		preview.node.nodeId,
		"tag:nas",
		"pending",
	])
		expect(html.slice(0, impact)).toContain(visible);
	expect(html).toContain("exactly [tag:nas]");
	expect(html).toContain("Tailscale has no conditional write");
	expect(html).toContain("manual re-authentication");
	expect(html).toContain('id="tag-nas-confirm"');
	expect(html).toContain("Approve only tag:nas");
	expect(html).not.toContain('id="tag-nas-build-plan"');
});

it("shows a Figma-11-style receipt only for matching confirmed read-back", () => {
	const html = render(
		<TailscaleTagOutcome preview={preview} job={successfulJob()} />,
	);
	expect(html).toContain('id="tag-nas-receipt"');
	expect(html).toContain("tag:nas confirmed for Media NAS");
	expect(html).toContain("tailscale.readback · tagged");
	expect(html).toContain("verify · succeeded");
	expect(html).toContain("Read-back confirmed exactly tag:nas.");
	expect(html).not.toContain("Monitoring active");
	expect(html).not.toContain("Media NAS is ready");
});

it("keeps mixed, mismatched, and unknown receipts in review without fake changes", () => {
	const mixed = successfulJob();
	mixed.status = "succeeded";
	mixed.result = { ...successResult, outcome: "unverified" };
	mixed.steps = mixed.steps.map((step) =>
		step.name === "verify" ? { ...step, status: "unverified" } : step,
	);
	const mismatched = successfulJob();
	mismatched.result = { ...successResult, nodeId: "other456" };
	const unknown: TagNasJob = {
		...pendingJob,
		status: "unverified",
	};
	for (const job of [mixed, mismatched, unknown]) {
		const html = render(<TailscaleTagOutcome preview={preview} job={job} />);
		expect(html).toContain("Tag outcome needs review");
		expect(html).not.toContain("tag:nas confirmed for Media NAS");
		expect(html).toContain("Ancharr did not retry");
	}
	expect(
		render(<TailscaleTagOutcome preview={preview} job={unknown} />),
	).toContain("no result or manual guidance");
});

it("distinguishes stale, rejected, and unknown outcomes without blind retry", () => {
	expect(
		tagNasErrorMessage("preview", new Response(null, { status: 409 })),
	).toContain("fresh preview");
	expect(
		tagNasErrorMessage("propose", new Response(null, { status: 409 })),
	).toContain("No approval was sent");
	expect(
		tagNasErrorMessage("approve", new Response(null, { status: 409 })),
	).toContain("not confirmed");
	expect(tagNasErrorMessage("approve", new Error("offline"))).toContain(
		"Outcome unknown",
	);
	expect(tagNasErrorMessage("approve", new Error("offline"))).toContain(
		"did not retry",
	);
});

it("selects without acknowledgement and binds preview and pending plan to the exact selection", () => {
	const selection = {
		consent: true,
		providerId: provider.id,
		nodeId: "node123",
	};
	expect(
		tagNasSelectionSchema.safeParse({
			...selection,
			acknowledgeOwnership: false,
			confirmName: "",
		}).success,
	).toBe(true);
	expect(
		tagNasSelectionSchema.safeParse({ ...selection, consent: false }).success,
	).toBe(false);
	expect(tagNasPreviewMatches(preview, preview.input)).toBe(true);
	for (const changed of [
		{ ...preview, input: { ...preview.input, nodeId: "other456" } },
		{ ...preview, node: { ...preview.node, nodeId: "other456" } },
		{ ...preview, host: { ...preview.host, id: "router" } },
		{ ...preview, confirmName: "other-node" },
	])
		expect(tagNasPreviewMatches(changed, preview.input)).toBe(false);
	expect(tagNasPendingMatches(pendingJob, preview, confirmation)).toBe(true);
	for (const job of [
		{ ...pendingJob, status: "succeeded" as const },
		{ ...pendingJob, action: "provision_private_route" },
		{ ...pendingJob, target: "tailscale-node:other456" },
		{
			...pendingJob,
			input: { ...(pendingJob.input as object), revision: "c".repeat(64) },
		},
		{
			...pendingJob,
			input: { ...(pendingJob.input as object), hostId: "router" },
		},
		{ ...pendingJob, input: { ...(pendingJob.input as object), extra: true } },
	])
		expect(tagNasPendingMatches(job as TagNasJob, preview, confirmation)).toBe(
			false,
		);
});
