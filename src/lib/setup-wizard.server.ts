import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { dbPath } from "#/db";

const file = path.join(path.dirname(dbPath), "wizard.json");

/** Setup interests an admin can pick; anything else is rejected or ignored. */
export const wizardGoals = ["infrastructure", "media", "smart", "ai"] as const;
export type WizardGoal = (typeof wizardGoals)[number];
export type WizardOutcome = "completed" | "skipped";

/** One admin's own setup progress. Never returned to another account. */
export interface WizardProgress {
	goals: WizardGoal[];
	outcome: WizardOutcome | null;
	updatedAt: string | null;
}

interface WizardState {
	enabled: boolean;
	users: Record<string, WizardProgress>;
}

const goal = z.enum(wizardGoals);
const outcome = z.enum(["completed", "skipped"]);
const storedProgress = z.object({
	goals: z.array(z.unknown()).catch([]),
	outcome: outcome.nullable().catch(null),
	updatedAt: z.string().nullable().catch(null),
});

/** POST body: any subset; `{ enabled }` alone keeps the original contract. */
export const wizardUpdateSchema = z
	.strictObject({
		enabled: z.boolean().optional(),
		goals: z
			.array(goal)
			.max(wizardGoals.length)
			.refine((items) => new Set(items).size === items.length, "Duplicate goal")
			.optional(),
		outcome: outcome.nullable().optional(),
	})
	.refine((body) => Object.keys(body).length > 0, "Empty update");
export type WizardUpdate = z.infer<typeof wizardUpdateSchema>;

function serialize(state: WizardState) {
	const users = Object.keys(state.users).length ? { users: state.users } : {};
	return `${JSON.stringify({ enabled: state.enabled, ...users })}\n`;
}

/** Compose supplies a default only when the persistent state file does not exist. */
export function initializeWizard(unclaimed: boolean) {
	try {
		fs.writeFileSync(
			file,
			serialize({
				enabled: unclaimed && process.env.ANCHARR_FIRST_RUN !== "false",
				users: {},
			}),
			{ flag: "wx", mode: 0o600 },
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** Malformed or partial files fail closed: disabled, with no progress. */
function readState(): WizardState {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return { enabled: false, users: {} };
	}
	const record =
		raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const users: Record<string, WizardProgress> = {};
	const stored = record.users;
	if (stored && typeof stored === "object" && !Array.isArray(stored))
		for (const [id, value] of Object.entries(stored)) {
			const parsed = storedProgress.safeParse(value);
			if (!parsed.success) continue;
			users[id] = {
				goals: [
					...new Set(
						parsed.data.goals.filter(
							(item): item is WizardGoal => goal.safeParse(item).success,
						),
					),
				],
				outcome: parsed.data.outcome,
				updatedAt: parsed.data.updatedAt,
			};
		}
	return { enabled: record.enabled === true, users };
}

function writeState(state: WizardState) {
	const tmp = `${file}.${randomUUID()}`;
	try {
		fs.writeFileSync(tmp, serialize(state), { flag: "wx", mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

export function wizardEnabled(): boolean {
	return readState().enabled;
}

const empty: WizardProgress = { goals: [], outcome: null, updatedAt: null };

/** The hub-wide flag plus only this account's own progress. */
export function readWizard(userId: string) {
	const state = readState();
	return { enabled: state.enabled, ...(state.users[userId] ?? empty) };
}

/** What an update makes of one account's guide. Reopening it clears only its finished outcome. */
export function wizardAfter<T extends Omit<WizardProgress, "updatedAt">>(
	current: T & { enabled: boolean },
	update: WizardUpdate,
): Omit<WizardProgress, "updatedAt"> & { enabled: boolean } {
	return {
		enabled: update.enabled ?? current.enabled,
		goals: update.goals ?? current.goals,
		outcome:
			update.outcome !== undefined
				? update.outcome
				: update.enabled
					? null
					: current.outcome,
	};
}

/**
 * Read, merge and atomically replace the file in one synchronous step, so
 * requests in this single-writer process cannot interleave. Fields that are
 * not sent are kept; reopening the guide clears only its finished outcome.
 */
export function updateWizard(userId: string | undefined, update: WizardUpdate) {
	const state = readState();
	if (update.enabled !== undefined) state.enabled = update.enabled;
	if (
		userId &&
		(update.goals || update.outcome !== undefined || update.enabled)
	) {
		const current = state.users[userId] ?? empty;
		const { goals, outcome } = wizardAfter(
			{ ...current, enabled: state.enabled },
			update,
		);
		state.users[userId] = {
			goals,
			outcome,
			updatedAt: new Date().toISOString(),
		};
	}
	writeState(state);
	return userId ? readWizard(userId) : { enabled: state.enabled, ...empty };
}
