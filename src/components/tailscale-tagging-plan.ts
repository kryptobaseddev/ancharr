import { z } from "zod";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import type { HubHost } from "./hub-data";

const nodeId = /^[A-Za-z0-9]{1,64}$/;
const TAG_NAS_ACTION = "tag_tailscale_nas";
const stepToken = /^[\w.:-]{1,64}$/;

export const tagNasInputSchema = z.strictObject({
	providerId: z.string().trim().min(1).max(128),
	hostId: z.string().regex(/^[\w.-]{1,128}$/),
	nodeId: z.string().regex(nodeId),
});
export type TagNasInput = z.infer<typeof tagNasInputSchema>;

const tagNasNodeSchema = z.object({
	nodeId: z.string().regex(nodeId),
	name: z.string(),
	hostname: z.string(),
	os: z.string(),
	addresses: z.array(z.string()),
	user: z.string(),
	tags: z.array(z.string()).optional(),
	authorized: z.boolean(),
	isExternal: z.boolean(),
	keyExpiryDisabled: z.boolean(),
	expires: z.string().nullable(),
	lastSeen: z.string().nullable(),
});

export const tagNasPreviewSchema = z.object({
	input: tagNasInputSchema,
	host: z.object({
		id: z.string(),
		name: z.string(),
		ip: z.string(),
		role: z.string(),
	}),
	node: tagNasNodeSchema,
	tag: z.literal("tag:nas"),
	confirmName: z.string(),
	effects: z.array(z.string()),
	canApply: z.boolean(),
	reason: z.string().optional(),
	revision: z.string().regex(/^[0-9a-f]{64}$/),
});
export type TagNasPreview = z.infer<typeof tagNasPreviewSchema>;

const tagNasResultSchema = z.object({
	providerId: z.string(),
	hostId: z.string(),
	nodeId: z.string(),
	nodeName: z.string(),
	previousUser: z.string(),
	tag: z.literal("tag:nas"),
	outcome: z.enum(["succeeded", "failed", "unverified"]),
	guidance: z.string(),
	verifiedAt: z.string().optional(),
});
const tagNasStepSchema = z.object({
	name: z.string().regex(stepToken),
	status: z.string().regex(stepToken),
	resourceId: z
		.string()
		.regex(/^[\w.:/-]{1,256}$/)
		.nullish(),
});
export const tagNasJobSchema = z.object({
	id: z.uuid(),
	action: z.literal(TAG_NAS_ACTION),
	target: z.string(),
	input: z.unknown(),
	planHash: z.string().length(64),
	status: z.enum(["pending", "succeeded", "failed", "unverified"]),
	result: tagNasResultSchema.nullable(),
	steps: z.array(tagNasStepSchema),
});
export type TagNasJob = z.infer<typeof tagNasJobSchema>;

export const tagNasFormSchema = z.object({
	consent: z.boolean().refine((value) => value, {
		message: "Consent to open the optional Tailscale tagging flow.",
	}),
	providerId: z.string().trim().min(1, "Choose a saved Tailscale connection."),
	nodeId: z
		.string()
		.regex(nodeId, "Choose an enrolled node from the saved list."),
	acknowledgeOwnership: z.boolean().refine((value) => value, {
		message:
			"Acknowledge that tag:nas replaces the user identity and changes access ownership.",
	}),
	confirmName: z.string(),
});
export type TagNasFormValues = z.input<typeof tagNasFormSchema>;
/** Selection step only: identity acknowledgement and typed name belong to the live preview. */
export const tagNasSelectionSchema = tagNasFormSchema.pick({
	consent: true,
	providerId: true,
	nodeId: true,
});
type TagNasConfirmation = {
	acknowledgeOwnership: boolean;
	confirmName: string;
};

const tagNasTarget = (id: string) => `tailscale-node:${id}`;

/** Same keys and values, no extras. */
function exactly(actual: unknown, expected: Record<string, unknown>): boolean {
	if (!actual || typeof actual !== "object" || Array.isArray(actual))
		return false;
	const record = actual as Record<string, unknown>;
	const keys = Object.keys(expected);
	return (
		Object.keys(record).length === keys.length &&
		keys.every((key) => record[key] === expected[key])
	);
}

/** The live preview describes exactly the host, connection and node that were selected. */
export function tagNasPreviewMatches(
	preview: TagNasPreview,
	selection: TagNasInput,
): boolean {
	return (
		exactly(preview.input, selection) &&
		preview.host.id === selection.hostId &&
		preview.node.nodeId === selection.nodeId &&
		preview.confirmName === preview.node.name
	);
}

/** A pending tag:nas job for exactly this reviewed preview and confirmation. */
export function tagNasPendingMatches(
	job: TagNasJob,
	preview: TagNasPreview,
	confirmation: TagNasConfirmation,
): boolean {
	return (
		job.status === "pending" &&
		job.action === TAG_NAS_ACTION &&
		job.target === tagNasTarget(preview.input.nodeId) &&
		job.result === null &&
		exactly(job.input, {
			...preview.input,
			revision: preview.revision,
			acknowledgeOwnership: true,
			confirmName: confirmation.confirmName,
		})
	);
}

const tagNasProposalInputSchema = tagNasInputSchema.extend({
	revision: z.string().regex(/^[0-9a-f]{64}$/),
	acknowledgeOwnership: z.literal(true),
	confirmName: z.string().min(1),
});

export function tagNasHostEligible(host: HubHost): boolean {
	return host.status !== "planned" && /\b(nas|storage)\b/i.test(host.role);
}

export function tailscaleTagProviders(providers: Provider[]): Provider[] {
	return providers.filter((provider) => provider.driver === "tailscale");
}

/** Only stable node IDs from the selected connection's latest successful saved check. */
export function tailscaleNodeChoices(provider?: Provider): ReadingItem[] {
	if (!provider?.reading?.ok) return [];
	return provider.reading.items.filter(
		(item) =>
			item.kind === "device" && /^node:[A-Za-z0-9]{1,64}$/.test(item.id),
	);
}

export function tagNasPreviewCommand(input: TagNasInput) {
	return { tailscaleTagPreview: tagNasInputSchema.parse(input) };
}

export function tagNasProposalCommand(
	preview: TagNasPreview,
	confirmation: TagNasConfirmation,
) {
	if (!preview.canApply)
		throw new Error("This tag:nas preview cannot be applied");
	if (confirmation.confirmName !== preview.confirmName) {
		throw new Error("The typed node name does not match the live preview");
	}
	return {
		action: "tag_tailscale_nas",
		input: tagNasProposalInputSchema.parse({
			...preview.input,
			revision: preview.revision,
			...confirmation,
		}),
	};
}

export function tagNasApprovalCommand(job: TagNasJob) {
	return { approve: job.id, planHash: job.planHash };
}

export function parseTailscaleTaggingCapability(data: unknown): boolean {
	return (
		z
			.object({
				tailscaleTagging: z.object({ available: z.boolean() }).optional(),
			})
			.parse(data).tailscaleTagging?.available === true
	);
}

export function parseTagNasPreviewResponse(data: unknown): TagNasPreview {
	return z.object({ preview: tagNasPreviewSchema }).parse(data).preview;
}

export function parseTagNasJobResponse(data: unknown): TagNasJob {
	return z.object({ job: tagNasJobSchema }).parse(data).job;
}

export function parseTagNasApprovalResponse(
	data: unknown,
	pending: TagNasJob,
): TagNasJob {
	const receipt = parseTagNasJobResponse(data);
	if (
		receipt.id !== pending.id ||
		receipt.planHash !== pending.planHash ||
		receipt.action !== pending.action ||
		receipt.target !== pending.target ||
		JSON.stringify(receipt.input) !== JSON.stringify(pending.input)
	) {
		throw new Error(
			"Approval receipt does not match the reviewed tag:nas plan",
		);
	}
	return receipt;
}

/** Exact success: settled result for this preview's IDs and node, valid time, and read-back journal evidence. */
export function tagNasSucceeded(
	job: TagNasJob,
	preview: TagNasPreview,
): boolean {
	const result = job.result;
	return (
		job.status === "succeeded" &&
		job.action === TAG_NAS_ACTION &&
		job.target === tagNasTarget(preview.input.nodeId) &&
		result?.providerId === preview.input.providerId &&
		result.hostId === preview.input.hostId &&
		result.nodeId === preview.input.nodeId &&
		result.nodeName === preview.node.name &&
		z.iso.datetime().safeParse(result.verifiedAt).success &&
		job.result?.outcome === "succeeded" &&
		job.result.tag === "tag:nas" &&
		job.steps.some(
			(step) => step.name === "tailscale.readback" && step.status === "tagged",
		) &&
		job.steps.some(
			(step) => step.name === "verify" && step.status === "succeeded",
		)
	);
}

export type TagNasPhase = "preview" | "propose" | "approve";

export function tagNasErrorMessage(phase: TagNasPhase, error: unknown): string {
	const status = error instanceof Response ? error.status : 0;
	if (status === 403) {
		return "Administrator access is required. No tag change was approved.";
	}
	if (status === 404) {
		return "Tailscale tagging is unavailable on this server. No tag change was approved.";
	}
	if (status === 409) {
		if (phase === "preview") {
			return "The saved node list, host, or connection changed. No plan was built. Reload the saved node list before a fresh preview.";
		}
		if (phase === "propose") {
			return "The device changed since this preview or cannot be tagged. No approval was sent. Request a fresh preview; Ancharr did not retry.";
		}
		return "This plan changed, expired, or is no longer pending. Approval was not confirmed. Check the action journal before a fresh preview; Ancharr did not retry.";
	}
	if (phase === "approve") {
		return status > 0 && status < 500
			? "The server rejected approval. Check the action journal before another attempt; Ancharr did not retry."
			: "Outcome unknown. Ancharr did not retry. Check the action journal and Tailscale Machines before another attempt.";
	}
	if (phase === "propose") {
		return status > 0 && status < 500
			? "The server rejected this plan. Review the exact node name and ownership acknowledgement. No approval was sent."
			: "Plan creation could not be confirmed. No approval was sent. Check the action journal before another attempt; Ancharr did not retry.";
	}
	return status > 0 && status < 500
		? "The server rejected this preview. Review the saved connection, recorded NAS host, and enrolled node. No plan was built or approved."
		: "The preview could not be confirmed. Ancharr did not retry, build a plan, or approve a change.";
}
