import { z } from "zod";
import type { DockerRestartDeps } from "#/lib/actions/docker-restart.server";
import type { ActionActor, proposeAction } from "#/lib/actions/journal.server";
import type { PrivateRouteDeps } from "#/lib/actions/private-route.server";
import type { TailscaleTagDeps } from "#/lib/actions/tailscale-tag.server";
import type { DownloadControlDeps } from "#/lib/adapters/download-control.server";
import type { OverseerrReviewDeps } from "#/lib/adapters/overseerr-review.server";
import type { AuthSession } from "#/lib/better-auth.server";
import type { RegistryPlan } from "#/lib/kb/akb/review.server";
import type { ActingOwner } from "#/lib/owner-proof.server";
import type { PinProof } from "#/lib/pins/pins.server";

export type ActionDeps = OverseerrReviewDeps &
	DownloadControlDeps &
	DockerRestartDeps &
	PrivateRouteDeps &
	TailscaleTagDeps;

type Job = ReturnType<typeof proposeAction>;

/** What only the owner may add while approving. It is used once and never stored with the job. */
export interface OwnerInput {
	/** The approving administrator's own session, for a step that needs its own proof. */
	session?: AuthSession;
	credential?: { identity?: string; token: string };
	confirm?: { confirmName: string; acknowledgeOwnership: true };
	/** One PIN check for this very plan, for an action that asks for one. */
	pin?: PinProof;
}

export interface Action {
	name: string;
	version: number;
	description: string;
	capability: string;
	input: z.ZodObject;
	output: z.ZodType;
	risk: "read" | "write";
	read?: (
		input: unknown,
		actor: ActionActor,
		issuer?: string,
	) => Promise<unknown>;
	plan?: (input: unknown, actor: ActionActor) => RegistryPlan;
	/** For proposals that must look something up first. Replaces the plan. */
	propose?: (
		input: unknown,
		actor: ActionActor,
		issuer?: string,
	) => Promise<Job>;
	/** Replaces the plan's own execute once the owner approves. */
	approve?: (
		id: string,
		planHash: string,
		owner: OwnerInput & { acting: ActingOwner },
		deps?: ActionDeps,
	) => Promise<Job>;
	/**
	 * What a waiting plan would replace, read now for its approval card, when the plan cannot say
	 * or says it in a shape nobody reads. Null when it replaces nothing; throws when it cannot tell.
	 * A plan for another system answers from its stored preview, which is as old as the plan.
	 */
	inForce?: (input: unknown, proposedAt?: Date) => unknown;
	/** For Ancharr's built-in assistant and the owner. Never an MCP tool, whatever a key's scope. */
	hubOnly?: boolean;
	/** Signed-in admin UI only: never an AI tool, MCP tool or machine-key action. */
	uiOnly?: boolean;
}

export function readAction<T extends z.ZodObject>(
	name: string,
	description: string,
	input: T,
	output: z.ZodType,
	read: (
		args: z.output<T>,
		actor: ActionActor,
		issuer?: string,
	) => Promise<unknown>,
	capability = "kb.read",
): Action {
	return {
		name,
		description,
		input,
		output,
		version: 1,
		risk: "read",
		capability,
		read: (args, actor, issuer) => read(input.parse(args), actor, issuer),
	};
}

export function writeAction<T extends z.ZodObject>(
	name: string,
	description: string,
	input: T,
	prepare: (
		args: z.output<T>,
		actor: ActionActor,
	) => Pick<
		RegistryPlan,
		"current" | "execute" | "target" | "patch" | "verify" | "expiresInMs"
	>,
): Action {
	return {
		name,
		description,
		input,
		version: 1,
		capability: "kb.propose",
		risk: "write",
		output: z.object({
			id: z.string(),
			status: z.literal("pending"),
			target: z.string(),
			expiresAt: z.string(),
			note: z.string().optional(),
		}),
		plan(rawInput, actor) {
			const args = input.parse(rawInput);
			return {
				action: name,
				version: this.version,
				input: args,
				actor,
				...prepare(args, actor),
			};
		},
	};
}
