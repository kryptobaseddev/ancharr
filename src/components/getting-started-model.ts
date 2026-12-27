import { sessionRequest } from "#/lib/owner-request";

export const gettingStartedGoals = [
	"infrastructure",
	"media",
	"smart",
	"ai",
] as const;

/** Goal identifiers shared with the per-admin server contract. */
export type GettingStartedGoal = (typeof gettingStartedGoals)[number];

/** Explicit owner exits; resuming clears either outcome on the server. */
export type GettingStartedOutcome = "completed" | "skipped";

/** Current-admin setup state, with a marker for the older enabled-only API. */
export interface WizardSnapshot {
	enabled: boolean;
	goals: GettingStartedGoal[];
	outcome: GettingStartedOutcome | null;
	updatedAt: string | null;
	serverBacked: boolean;
}

/** Accept only known goal labels and discard malformed or duplicate values. */
export function parseGettingStartedGoals(input: unknown): GettingStartedGoal[] {
	if (!Array.isArray(input)) return [];
	return [
		...new Set(
			input.filter(
				(goal): goal is GettingStartedGoal =>
					typeof goal === "string" &&
					gettingStartedGoals.includes(goal as GettingStartedGoal),
			),
		),
	];
}

/** Validate the current-admin response while recognizing the v0.1.2 shape. */
export function parseWizardSnapshot(input: unknown): WizardSnapshot {
	if (!input || typeof input !== "object" || !("enabled" in input))
		throw new Error("Invalid setup response");
	if (typeof input.enabled !== "boolean")
		throw new Error("Invalid setup response");
	const record = input as Record<string, unknown>;
	const serverBacked = Array.isArray(record.goals);
	return {
		enabled: record.enabled === true,
		goals: serverBacked ? parseGettingStartedGoals(record.goals) : [],
		outcome:
			record.outcome === "completed" || record.outcome === "skipped"
				? record.outcome
				: null,
		updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
		serverBacked,
	};
}

/** Read the hub flag and only the signed-in admin's goals and outcome. */
export async function readWizard(): Promise<WizardSnapshot> {
	return parseWizardSnapshot(
		await sessionRequest<unknown>("/api/setup?wizard"),
	);
}

/** Persist selected goals on the server; legacy callers use local fallback. */
export async function saveWizardGoals(
	goals: GettingStartedGoal[],
): Promise<WizardSnapshot> {
	return parseWizardSnapshot(
		await sessionRequest<unknown>("/api/setup?wizard", { goals }),
	);
}

/** Deliberately reopen the guide and clear its previous exit outcome. */
export async function resumeWizard(): Promise<WizardSnapshot> {
	return parseWizardSnapshot(
		await sessionRequest<unknown>("/api/setup?wizard", { enabled: true }),
	);
}

/**
 * Redirect to `#welcome` only on fresh/overview entry when the guide is enabled
 * and this admin has not already recorded a skipped or completed outcome.
 * Resolved device routes and intentional deep links are never hijacked.
 */
export function shouldAutoOpenWelcome(
	snapshot: Pick<WizardSnapshot, "enabled" | "outcome">,
	route: string,
): boolean {
	if (!snapshot.enabled || snapshot.outcome !== null) return false;
	return (
		!route || route === "#" || route === "#overview" || route === "overview"
	);
}

/** Close with a distinct outcome; serverBacked defaults true for current servers. */
export async function exitWizard(
	outcome: GettingStartedOutcome,
	serverBacked = true,
): Promise<WizardSnapshot> {
	return parseWizardSnapshot(
		await sessionRequest<unknown>(
			"/api/setup?wizard",
			serverBacked ? { enabled: false, outcome } : { enabled: false },
		),
	);
}
