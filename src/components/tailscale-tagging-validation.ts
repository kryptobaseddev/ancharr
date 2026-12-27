import {
	array,
	boolean,
	type Infer,
	isoDateTimePattern,
	literal,
	object,
	oneOf,
	strictObject,
	string,
	unknown,
	uuid,
} from "#/lib/checks";
import { isOfflineWriteBlockedError } from "#/lib/offline-status";

const nodeId = /^[A-Za-z0-9]{1,64}$/;
const TAG_NAS_ACTION = "tag_tailscale_nas";
const stepToken = /^[\w.:-]{1,64}$/;

export const tagNasInputSchema = strictObject({
	providerId: string().trim().min(1).max(128),
	hostId: string().regex(/^[\w.-]{1,128}$/),
	nodeId: string().regex(nodeId),
});
export type TagNasInput = Infer<typeof tagNasInputSchema>;

const tagNasNodeSchema = object({
	nodeId: string().regex(nodeId),
	name: string(),
	hostname: string(),
	os: string(),
	addresses: array(string()),
	user: string(),
	tags: array(string()).optional(),
	authorized: boolean(),
	isExternal: boolean(),
	keyExpiryDisabled: boolean(),
	expires: string().nullable(),
	lastSeen: string().nullable(),
});

export const tagNasPreviewSchema = object({
	input: tagNasInputSchema,
	host: object({
		id: string(),
		name: string(),
		ip: string(),
		role: string(),
	}),
	node: tagNasNodeSchema,
	tag: literal("tag:nas"),
	confirmName: string(),
	effects: array(string()),
	canApply: boolean(),
	reason: string().optional(),
	revision: string().regex(/^[0-9a-f]{64}$/),
});
export type TagNasPreview = Infer<typeof tagNasPreviewSchema>;

const tagNasResultSchema = object({
	providerId: string(),
	hostId: string(),
	nodeId: string(),
	nodeName: string(),
	previousUser: string(),
	tag: literal("tag:nas"),
	outcome: oneOf(["succeeded", "failed", "unverified"]),
	guidance: string(),
	verifiedAt: string().optional(),
});
const tagNasStepSchema = object({
	name: string().regex(stepToken),
	status: string().regex(stepToken),
	resourceId: string()
		.regex(/^[\w.:/-]{1,256}$/)
		.nullish(),
});
export const tagNasJobSchema = object({
	id: uuid(),
	action: literal(TAG_NAS_ACTION),
	target: string(),
	input: unknown(),
	planHash: string().length(64),
	status: oneOf(["pending", "succeeded", "failed", "unverified"]),
	result: tagNasResultSchema.nullable(),
	steps: array(tagNasStepSchema),
});
export type TagNasJob = Infer<typeof tagNasJobSchema>;

export const tagNasFormSchema = object({
	consent: boolean().refine(
		(value) => value,
		"Consent to open the optional Tailscale tagging flow.",
	),
	providerId: string().trim().min(1, "Choose a saved Tailscale connection."),
	nodeId: string().regex(
		nodeId,
		"Choose an enrolled node from the saved list.",
	),
	acknowledgeOwnership: boolean().refine(
		(value) => value,
		"Acknowledge that tag:nas replaces the user identity and changes access ownership.",
	),
	confirmName: string(),
});
export type TagNasFormValues = Infer<typeof tagNasFormSchema>;
/** Selection step only: identity acknowledgement and typed name belong to the live preview. */
export const tagNasSelectionSchema = tagNasFormSchema.pick([
	"consent",
	"providerId",
	"nodeId",
]);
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
	revision: string().regex(/^[0-9a-f]{64}$/),
	acknowledgeOwnership: literal(true),
	confirmName: string().min(1),
});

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
		object({
			tailscaleTagging: object({ available: boolean() }).optional(),
		}).parse(data).tailscaleTagging?.available === true
	);
}

export function parseTagNasPreviewResponse(data: unknown): TagNasPreview {
	return object({ preview: tagNasPreviewSchema }).parse(data).preview;
}

export function parseTagNasJobResponse(data: unknown): TagNasJob {
	return object({ job: tagNasJobSchema }).parse(data).job;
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
		isoDateTimePattern.test(result.verifiedAt ?? "") &&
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
	if (isOfflineWriteBlockedError(error))
		return "You are offline, so nothing was sent and nothing changed. Try again once you are connected.";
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
