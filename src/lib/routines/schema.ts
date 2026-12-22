import { z } from "zod";
import { drivers } from "#/lib/adapters/providers";
import { checkFields, checkOps, readingKinds, severities } from "./catalog";

const text = (max: number) => z.string().trim().min(1).max(max);

/** One validated custom check, shared by the admin API and agent proposals. */
export const customCheckInputSchema = z
	.strictObject({
		title: text(80).describe("Short name, e.g. 'Plex transcoder busy'"),
		severity: z.enum(severities).default("warning"),
		enabled: z.boolean().default(true),
		match: z
			.strictObject({
				driver: z
					.enum(drivers)
					.optional()
					.describe("Only connections of this type"),
				providerId: z
					.string()
					.max(128)
					.optional()
					.describe("Only this connection"),
				kind: z
					.enum(readingKinds)
					.optional()
					.describe("Only items of this kind"),
				name: z
					.string()
					.trim()
					.max(80)
					.optional()
					.describe("Item name contains this text (case-insensitive)"),
			})
			.default({}),
		when: z.strictObject({
			field: z.enum(checkFields),
			label: z
				.string()
				.regex(/^[\w.-]{1,40}$/)
				.optional()
				.describe("Label key, required when field is label"),
			op: z.enum(checkOps),
			value: text(80),
		}),
	})
	.refine((check) => check.when.field !== "label" || !!check.when.label, {
		message: "A label check needs a label key",
		path: ["when", "label"],
	})
	.refine(
		(check) =>
			!["above", "below"].includes(check.when.op) ||
			Number.isFinite(Number.parseFloat(check.when.value)),
		{ message: "Numeric comparisons need a number", path: ["when", "value"] },
	);

export type CustomCheckInput = z.output<typeof customCheckInputSchema>;
