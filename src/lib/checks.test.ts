import { describe, expect, it } from "vitest";
import {
	boolean,
	CheckError,
	object,
	positiveInt,
	strictObject,
	string,
} from "./checks";

const form = object({
	name: string()
		.trim()
		.min(2, "Too short.")
		.refine((value) => /[a-z]/i.test(value), "Needs a letter."),
	on: boolean(),
	id: string(),
}).superRefine((value, add) => {
	if (value.on && !value.id) add(["id"], "Choose one.");
});

describe("checks", () => {
	it("reports every failing check per field, as Zod does, and trims output", () => {
		const result = form.safeParse({ name: " ", on: true, id: "" });
		expect(result.success).toBe(false);
		if (result.success) return;
		expect(
			result.error.issues.map((issue) => [issue.path, issue.message]),
		).toEqual([
			[["name"], "Too short."],
			[["name"], "Needs a letter."],
			[["id"], "Choose one."],
		]);
		expect(form.parse({ name: " ab ", on: false, id: "", extra: 1 })).toEqual({
			name: "ab",
			on: false,
			id: "",
		});
	});

	it("stops at a type mismatch and rejects unknown keys on strict objects", () => {
		const strict = strictObject({ count: positiveInt(5) });
		expect(() => strict.parse({ count: "1" })).toThrow(CheckError);
		expect(strict.safeParse({ count: 9, x: 1 }).success).toBe(false);
		expect(strict.parse({ count: 5 })).toEqual({ count: 5 });
	});

	it.each([
		"toString",
		"constructor",
		"__proto__",
	])("rejects an undeclared own %s key only in strict mode", (key) => {
		const shape = { name: string() };
		const known = { name: "example" };
		const input = { ...known, [key]: "extra" };
		expect(Object.hasOwn(input, key)).toBe(true);
		const strict = strictObject(shape);
		expect(strict.parse(known)).toEqual(known);
		expect(() => strict.parse(input)).toThrow(`Unrecognized key: "${key}"`);
		expect(object(shape).parse(input)).toEqual(known);
	});

	it("validates as a Standard Schema for TanStack Form", () => {
		expect(
			form["~standard"].validate({ name: "x", on: false, id: "" }),
		).toEqual({ issues: [{ message: "Too short.", path: ["name"] }] });
		expect(
			form["~standard"].validate({ name: "ok", on: false, id: "" }),
		).toEqual({ value: { name: "ok", on: false, id: "" } });
	});
});
