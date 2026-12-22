import { z } from "zod";
import type { Provider } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import type { HubHost, HubService } from "./hub-data";

export const routeTargetSchema = z.strictObject({
	targetType: z.enum(["host", "service"]),
	targetId: z.string().regex(/^[\w.-]{1,128}$/),
});
export type RouteTarget = z.infer<typeof routeTargetSchema>;
export type RouteTargetOption = RouteTarget & {
	key: string;
	name: string;
	ip: string;
	detail: string;
	domain?: string;
};

export const routeInputSchema = routeTargetSchema.extend({
	label: z
		.string()
		.trim()
		.min(1, "Enter a hostname for the private route.")
		.max(63)
		.regex(
			/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
			"Use lowercase letters, numbers and interior hyphens only.",
		),
	dnsProviderId: z
		.string()
		.trim()
		.min(1, "Choose a saved DNS connection.")
		.max(128),
	proxy: z
		.strictObject({
			providerId: z.string().trim().min(1).max(128),
			accessListId: z.int().positive().max(2_147_483_647),
			certificateId: z.int().positive().max(2_147_483_647),
		})
		.optional(),
});
export type RouteInput = z.infer<typeof routeInputSchema>;

export const routePreviewSchema = z.object({
	input: routeInputSchema,
	fqdn: z.string().min(1),
	recordIp: z.string().min(1),
	upstream: z.string().min(1),
	zone: z.string().min(1),
	dns: z.enum(["create", "matching", "conflict"]),
	proxy: z.enum(["off", "create", "matching", "conflict"]),
	canApply: z.boolean(),
	reason: z.string().optional(),
	revision: z.string().regex(/^[0-9a-f]{64}$/),
});
export type RoutePreview = z.infer<typeof routePreviewSchema>;

const routeResultSchema = z.object({
	targetType: z.enum(["host", "service"]),
	targetId: z.string(),
	fqdn: z.string(),
	recordIp: z.string(),
	upstream: z.string(),
	zone: z.string(),
	dns: z.enum(["create", "matching", "conflict"]),
	proxy: z.enum(["off", "create", "matching", "conflict"]),
	outcome: z.enum(["succeeded", "unverified", "failed"]),
	guidance: z.string(),
	kbRecorded: z.boolean(),
	verifiedAt: z.string().optional(),
});
const stepToken = /^[\w.:-]{1,64}$/;
const routeStepSchema = z.object({
	name: z.string().regex(stepToken),
	status: z.string().regex(stepToken),
	// The server's resourceToken, or the journal target route:<fqdn> (FQDN up to 253).
	resourceId: z
		.string()
		.regex(/^(?:[\w.:/-]{1,256}|route:[\w.-]{1,253})$/)
		.nullish(),
});
export const routeJobSchema = z.object({
	id: z.uuid(),
	planHash: z.string().length(64),
	status: z.enum(["pending", "succeeded", "unverified", "failed"]),
	result: routeResultSchema.nullable(),
	steps: z.array(routeStepSchema),
});
export type RouteJob = z.infer<typeof routeJobSchema>;

/** A route succeeded only when job status, result outcome and the KB record agree. */
export function routeSucceeded(job: RouteJob): boolean {
	return (
		job.status === "succeeded" &&
		job.result?.outcome === "succeeded" &&
		job.result.kbRecorded === true
	);
}

/** Parse the actual preview response envelope from POST /api/actions. */
export function parseRoutePreviewResponse(data: unknown): RoutePreview {
	return z.object({ preview: routePreviewSchema }).parse(data).preview;
}

/** Parse a plan or approval receipt, discarding unrelated journal fields. */
export function parseRouteJobResponse(data: unknown): RouteJob {
	return z.object({ job: routeJobSchema }).parse(data).job;
}

/** Reject an approval receipt that does not match the reviewed job and hash. */
export function parseApprovalResponse(
	data: unknown,
	pending: RouteJob,
): RouteJob {
	const receipt = parseRouteJobResponse(data);
	if (receipt.id !== pending.id || receipt.planHash !== pending.planHash) {
		throw new Error("Approval receipt does not match the reviewed plan");
	}
	return receipt;
}

export const routeFormSchema = z
	.object({
		target: z.string().min(1, "Choose a recorded device or service."),
		label: routeInputSchema.shape.label,
		dnsProviderId: routeInputSchema.shape.dnsProviderId,
		proxyEnabled: z.boolean(),
		proxyProviderId: z.string(),
		accessListId: z.string(),
		certificateId: z.string(),
	})
	.superRefine((value, context) => {
		if (!value.proxyEnabled) return;
		if (!value.proxyProviderId) {
			context.addIssue({
				code: "custom",
				path: ["proxyProviderId"],
				message: "Choose a saved proxy connection or turn off the proxy.",
			});
		}
		for (const field of ["accessListId", "certificateId"] as const) {
			if (!/^[1-9]\d*$/.test(value[field])) {
				context.addIssue({
					code: "custom",
					path: [field],
					message: "Enter an existing positive integer ID.",
				});
			}
		}
	});
export type RouteFormValues = z.input<typeof routeFormSchema>;

/** Existing inventory eligible for provisioning; planned devices are excluded. */
export function routeTargets(
	inventory: KnowledgeArchive["inventory"],
): RouteTargetOption[] {
	const host = (item: HubHost): RouteTargetOption => ({
		key: `host:${item.id}`,
		targetType: "host",
		targetId: item.id,
		name: item.name,
		ip: item.ip,
		detail: `Device · ${item.ip}`,
	});
	const service = (item: HubService): RouteTargetOption => ({
		key: `service:${item.id}`,
		targetType: "service",
		targetId: item.id,
		name: item.name,
		ip: item.ip,
		detail: `Service · ${item.ip}:${item.port}`,
		domain: item.domain,
	});
	return [
		...(inventory.hosts ?? [])
			.filter((item) => item.status !== "planned")
			.map(host),
		...(inventory.services ?? []).map(service),
	];
}

/** Saved NPM connections at the recorded private ingress only. */
export function routeProxyProviders(
	providers: Provider[],
	inventory: KnowledgeArchive["inventory"],
): Provider[] {
	const ingress = inventory.network?.dns?.wildcardTarget;
	if (!ingress) return [];
	return providers.filter((provider) => {
		if (provider.driver !== "npm") return false;
		try {
			return new URL(provider.baseUrl).hostname === ingress;
		} catch {
			return false;
		}
	});
}

/** Map native form values to the narrow provisioning contract. */
export function routeInputFromForm(
	value: RouteFormValues,
	targets: RouteTargetOption[],
): RouteInput {
	const target = targets.find((item) => item.key === value.target);
	if (!target) throw new Error("Choose a recorded device or service.");
	return routeInputSchema.parse({
		targetType: target.targetType,
		targetId: target.targetId,
		label: value.label,
		dnsProviderId: value.dnsProviderId,
		...(value.proxyEnabled && {
			proxy: {
				providerId: value.proxyProviderId,
				accessListId: Number(value.accessListId),
				certificateId: Number(value.certificateId),
			},
		}),
	});
}

/** Build the admin-only server preview request. */
export function previewCommand(input: RouteInput) {
	return { routePreview: input };
}

/** Reuse the exact server-returned input and revision for plan creation. */
export function provisionCommand(preview: RoutePreview) {
	return {
		action: "provision_private_route",
		input: { ...preview.input, revision: preview.revision },
	};
}

/** Build the exact job approval pair used by the existing action shape. */
export function approvalCommand(job: RouteJob) {
	return { approve: job.id, planHash: job.planHash };
}

export type RoutePhase = "preview" | "provision" | "approve";

/** Distinguish stale/rejected work from an outcome the client cannot know. */
export function routeErrorMessage(phase: RoutePhase, error: unknown): string {
	const status = error instanceof Response ? error.status : 0;
	if (status === 403) {
		return "Administrator access is required. No route change was approved.";
	}
	if (status === 409) {
		if (phase === "preview") {
			return "The recorded inventory or saved connections cannot support this preview. Review the prerequisites and request a new preview; no plan was built or approved.";
		}
		if (phase === "provision") {
			return "This preview is stale. No approval was sent. Request a fresh preview before deliberately building a new plan.";
		}
		return "This plan is stale or the inventory changed. Approval was not confirmed. Check the action journal before building another plan.";
	}
	if (phase === "approve") {
		return status > 0 && status < 500
			? "The server rejected approval. Check the action journal before another attempt; Ancharr did not retry."
			: "Outcome unknown. Ancharr did not retry. Check the action journal and the saved providers before another attempt.";
	}
	if (phase === "provision") {
		return status > 0 && status < 500
			? "The server could not build this plan. No approval was sent. Review the preview and prerequisites."
			: "Plan creation could not be confirmed. Ancharr did not retry or approve anything. Check the action journal before another attempt.";
	}
	return status > 0 && status < 500
		? "The server could not prepare this preview. No plan was built or approved. Review the configuration and prerequisites."
		: "The preview could not be confirmed. Ancharr did not retry, build a plan, or approve a change.";
}
