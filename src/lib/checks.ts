/**
 * Zod-free validation for browser bundles: the small subset of Zod's API that client screens use,
 * with Zod's issue messages, Standard Schema support for TanStack Form, and no runtime dependency.
 * Server routes keep validating with Zod; this only keeps Zod out of client chunks.
 */
export type Issue = { message: string; path: PropertyKey[] };
export type Infer<S> = S extends Schema<infer T> ? T : never;
type Run<T> = (input: unknown, path: PropertyKey[], issues: Issue[]) => T;
type Parsed<T> =
	| { success: true; data: T }
	| { success: false; error: { issues: Issue[] } };

/** Zod's name for the type it received. */
function received(input: unknown): string {
	return input === null
		? "null"
		: Array.isArray(input)
			? "array"
			: typeof input;
}

/** Type mismatches stop further checks on that value, as Zod aborts on invalid_type. */
const fatal = new WeakSet<Issue>();

function fail(
	issues: Issue[],
	path: PropertyKey[],
	message: string,
	stop = false,
): void {
	const issue = { message, path };
	if (stop) fatal.add(issue);
	issues.push(issue);
}

/** Every listed issue, the way Zod's own parse error reports them. */
export class CheckError extends Error {
	constructor(readonly issues: Issue[]) {
		super(issues.map((issue) => issue.message).join(" "));
		this.name = "CheckError";
	}
}

export class Schema<T> {
	readonly optionalKey: boolean = false;
	constructor(readonly run: Run<T>) {}

	readonly "~standard" = {
		version: 1 as const,
		vendor: "ancharr",
		validate: (
			value: unknown,
		): { value: T; issues?: undefined } | { issues: Issue[] } => {
			const result = this.safeParse(value);
			return result.success
				? { value: result.data }
				: { issues: result.error.issues };
		},
	};

	safeParse(input: unknown): Parsed<T> {
		const issues: Issue[] = [];
		const data = this.run(input, [], issues);
		return issues.length
			? { success: false, error: { issues } }
			: { success: true, data };
	}

	parse(input: unknown): T {
		const result = this.safeParse(input);
		if (!result.success) throw new CheckError(result.error.issues);
		return result.data;
	}

	optional(): OptionalSchema<T> {
		return new OptionalSchema((input, path, issues) =>
			input === undefined ? undefined : this.run(input, path, issues),
		);
	}

	nullable(): Schema<T | null> {
		return new Schema((input, path, issues) =>
			input === null ? null : this.run(input, path, issues),
		);
	}

	nullish(): OptionalSchema<T | null> {
		return this.nullable().optional();
	}

	/** Runs after the value's own checks unless its type was wrong. */
	refine(ok: (value: T) => boolean, message: string): Schema<T> {
		return this.superRefine((value, add) => {
			if (!ok(value)) add([], message);
		});
	}

	superRefine(
		check: (
			value: T,
			add: (path: PropertyKey[], message: string) => void,
		) => void,
	): Schema<T> {
		return new Schema((input, path, issues) => {
			const before = issues.length;
			const value = this.run(input, path, issues);
			if (issues.slice(before).some((issue) => fatal.has(issue))) return value;
			check(value, (at, message) => fail(issues, [...path, ...at], message));
			return value;
		});
	}
}

export class OptionalSchema<T> extends Schema<T | undefined> {
	override readonly optionalKey = true as const;
}

type Step =
	| { map: (value: string) => string }
	| { ok: (value: string) => boolean; message: string };

/** A string schema; every check runs and reports, as Zod's non-aborting checks do. */
export class StringSchema extends Schema<string> {
	constructor(
		private readonly steps: Step[] = [],
		private readonly typeMessage?: string,
	) {
		super((input, path, issues) => {
			if (typeof input !== "string") {
				fail(
					issues,
					path,
					typeMessage ??
						`Invalid input: expected string, received ${received(input)}`,
					true,
				);
				return "";
			}
			let value = input;
			for (const step of steps) {
				if ("map" in step) value = step.map(value);
				else if (!step.ok(value)) fail(issues, path, step.message);
			}
			return value;
		});
	}

	private with(step: Step): StringSchema {
		return new StringSchema([...this.steps, step], this.typeMessage);
	}

	trim(): StringSchema {
		return this.with({ map: (value) => value.trim() });
	}

	toLowerCase(): StringSchema {
		return this.with({ map: (value) => value.toLowerCase() });
	}

	min(size: number, message?: string): StringSchema {
		return this.with({
			ok: (value) => value.length >= size,
			message:
				message ?? `Too small: expected string to have >=${size} characters`,
		});
	}

	max(size: number, message?: string): StringSchema {
		return this.with({
			ok: (value) => value.length <= size,
			message:
				message ?? `Too big: expected string to have <=${size} characters`,
		});
	}

	length(size: number): StringSchema {
		return this.min(
			size,
			`Too small: expected string to have exactly ${size} characters`,
		).max(size, `Too big: expected string to have exactly ${size} characters`);
	}

	regex(pattern: RegExp, message?: string): StringSchema {
		return this.with({
			ok: (value) => pattern.test(value),
			message: message ?? `Invalid string: must match pattern ${pattern}`,
		});
	}

	override refine(
		ok: (value: string) => boolean,
		message: string,
	): StringSchema {
		return this.with({ ok, message });
	}
}

/** `message` replaces every issue's text, as Zod's format schemas such as z.ipv4 do. */
export const string = (message?: string): StringSchema =>
	new StringSchema([], message);

/** Zod's ipv4, uuid (RFC 9562 versions 1-8, nil, max) and default iso datetime patterns. */
export const ipv4Pattern =
	/^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
export const uuidPattern =
	/^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
export const isoDateTimePattern =
	/^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z))$/;
export const uuid = (): StringSchema =>
	string().regex(uuidPattern, "Invalid UUID");

/** A safe integer that is positive and at most `max`. */
export const positiveInt = (max: number): Schema<number> =>
	new Schema((input, path, issues) => {
		if (typeof input !== "number" || !Number.isSafeInteger(input)) {
			fail(
				issues,
				path,
				`Invalid input: expected int, received ${received(input)}`,
				true,
			);
			return 0;
		}
		if (input <= 0) fail(issues, path, "Too small: expected number to be >0");
		if (input > max)
			fail(issues, path, `Too big: expected number to be <=${max}`);
		return input;
	});

export const boolean = (): Schema<boolean> =>
	new Schema((input, path, issues) => {
		if (typeof input !== "boolean")
			fail(
				issues,
				path,
				`Invalid input: expected boolean, received ${received(input)}`,
				true,
			);
		return input === true;
	});

export const unknown = (): Schema<unknown> => new Schema((input) => input);

export const literal = <const L extends string | boolean>(
	expected: L,
): Schema<L> =>
	new Schema((input, path, issues) => {
		if (input !== expected)
			fail(
				issues,
				path,
				`Invalid input: expected ${JSON.stringify(expected)}`,
				true,
			);
		return expected;
	});

export const oneOf = <const V extends readonly string[]>(
	values: V,
): Schema<V[number]> =>
	new Schema((input, path, issues) => {
		if (!values.includes(input as string))
			fail(
				issues,
				path,
				`Invalid option: expected one of ${values.map((value) => JSON.stringify(value)).join("|")}`,
				true,
			);
		return input as V[number];
	});

export const array = <T>(item: Schema<T>): Schema<T[]> =>
	new Schema((input, path, issues) => {
		if (!Array.isArray(input)) {
			fail(
				issues,
				path,
				`Invalid input: expected array, received ${received(input)}`,
				true,
			);
			return [];
		}
		return input.map((value, index) =>
			item.run(value, [...path, index], issues),
		);
	});

type Shape = Record<string, Schema<unknown>>;
type ShapeOutput<S extends Shape> = {
	[K in keyof S as S[K]["optionalKey"] extends true ? never : K]: Infer<S[K]>;
} & {
	[K in keyof S as S[K]["optionalKey"] extends true ? K : never]?: Infer<S[K]>;
} extends infer O
	? { [K in keyof O]: O[K] }
	: never;

/** An object schema: `strict` rejects unknown keys, otherwise they are dropped as Zod does. */
export class ObjectSchema<S extends Shape> extends Schema<ShapeOutput<S>> {
	constructor(
		readonly shape: S,
		private readonly strict = false,
	) {
		super((input, path, issues) => {
			if (!input || typeof input !== "object" || Array.isArray(input)) {
				fail(
					issues,
					path,
					`Invalid input: expected object, received ${received(input)}`,
					true,
				);
				return {} as ShapeOutput<S>;
			}
			const record = input as Record<string, unknown>;
			const output: Record<string, unknown> = {};
			for (const [key, schema] of Object.entries(shape)) {
				const value = schema.run(record[key], [...path, key], issues);
				if (value !== undefined) output[key] = value;
			}
			if (strict)
				for (const key of Object.keys(record))
					if (!Object.hasOwn(shape, key))
						fail(issues, path, `Unrecognized key: "${key}"`);
			return output as ShapeOutput<S>;
		});
	}

	extend<E extends Shape>(extra: E): ObjectSchema<Omit<S, keyof E> & E> {
		return new ObjectSchema(
			{ ...this.shape, ...extra } as Omit<S, keyof E> & E,
			this.strict,
		);
	}

	pick<K extends keyof S & string>(
		keys: readonly K[],
	): ObjectSchema<Pick<S, K>> {
		const picked = Object.fromEntries(
			keys.map((key) => [key, this.shape[key]]),
		);
		return new ObjectSchema(picked as Pick<S, K>, this.strict);
	}
}

export const object = <S extends Shape>(shape: S): ObjectSchema<S> =>
	new ObjectSchema(shape);
export const strictObject = <S extends Shape>(shape: S): ObjectSchema<S> =>
	new ObjectSchema(shape, true);
