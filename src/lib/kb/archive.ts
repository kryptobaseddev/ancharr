import { z } from "zod";

/** Fixed message keeps rejected input out of HTTP responses and tool logs. */
export class KnowledgeValidationError extends Error {
	constructor() {
		super("Invalid knowledge base data");
	}
}

const sensitiveKey =
	/password|passwd|secret|token|authorization|api[-_ ]?key|private[-_ ]?key|credential|cookie/i;
const sensitiveText =
	/-----BEGIN [^\n]*PRIVATE KEY-----|\b(?:bearer|basic)\s+[\w+/=-]{8,}|\bsk-[\w-]{16,}|:\/\/[^\s/]+@|(?:password|passwd|secret|token|api[-_ ]?key|authorization)["']?\s*[:=]\s*\S/i;

/** Screen legacy probe and hardware metadata before recursive JSON validation. */
export function assertSafeKnowledge(input: unknown, depth = 0): void {
	if (depth > 32) throw new KnowledgeValidationError();
	if (typeof input === "string" && sensitiveText.test(input)) {
		throw new KnowledgeValidationError();
	}
	if (input && typeof input === "object") {
		for (const [key, value] of Object.entries(input)) {
			if (sensitiveKey.test(key) || sensitiveText.test(key))
				throw new KnowledgeValidationError();
			assertSafeKnowledge(value, depth + 1);
		}
	}
}

const text = z.string().max(65536);
const required = text.trim().min(1);
const id = z.string().regex(/^[\w.-]{1,128}$/);
const ip = z.union([z.ipv4(), z.ipv6()]);
const port = z.int().min(1).max(65535);
const url = z.url({ protocol: /^https?$/, abort: true }).refine((value) => {
	const parsed = new URL(value);
	return !parsed.username && !parsed.password && !parsed.search;
});
const probe = z
	.object({
		type: required.optional(),
		host: required.optional(),
		port: port.optional(),
		url: url.optional(),
	})
	.catchall(z.json());

const network = z.strictObject({
	subnet: z.union([z.cidrv4(), z.cidrv6()]).optional(),
	gateway: z
		.strictObject({
			ip: ip.optional(),
			device: text.optional(),
			dhcpPool: text.optional(),
			portForwards: z
				.array(
					z.strictObject({
						external: port,
						target: required,
						service: required,
					}),
				)
				.optional(),
		})
		.optional(),
	dns: z
		.strictObject({
			primary: text.optional(),
			secondary: text.optional(),
			provider: text.optional(),
			wildcardTarget: text.optional(),
			sslCert: text.optional(),
		})
		.optional(),
});

const host = z.strictObject({
	id,
	name: required,
	role: required,
	ip,
	aliasIps: z.array(ip).optional(),
	mac: text.optional(),
	os: text.optional(),
	status: required.optional(),
	statusNote: text.optional(),
	hardware: z.record(z.string(), z.json()).optional(),
	probe: probe.optional(),
	url: url.optional(),
	ssh: text.optional(),
	volumes: z
		.array(
			z.strictObject({
				name: required,
				raid: text.optional(),
				filesystem: text.optional(),
				capacity: text.optional(),
				state: required.optional(),
				note: text.optional(),
			}),
		)
		.optional(),
	drives: z
		.array(
			z.strictObject({
				bay: required,
				dev: text.optional(),
				model: text.optional(),
				size: text.optional(),
				serial: text.optional(),
				pool: text.optional(),
				status: required.optional(),
			}),
		)
		.optional(),
});

const inventory = z.strictObject({
	$schema: url.optional(),
	updated: text.optional(),
	owner: required.optional(),
	domain: required.optional(),
	network: network.optional(),
	hosts: z.array(host).optional(),
	links: z
		.array(
			z.strictObject({
				from: id,
				to: id,
				label: required,
				type: required.optional(),
			}),
		)
		.optional(),
	services: z
		.array(
			z.strictObject({
				id,
				name: required,
				category: required,
				host: id.optional(),
				container: text.optional(),
				ip,
				port,
				domain: text.optional(),
				url,
				probe: probe.optional(),
				desc: text.optional(),
			}),
		)
		.optional(),
});

const fact = z.strictObject({
	slug: z
		.string()
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.max(256),
	category: z.enum([
		"topology",
		"hardware",
		"storage",
		"network",
		"runbook",
		"decision",
		"caveat",
		"planned",
	]),
	title: required,
	summary: required,
	content: required,
	tags: z.array(text).optional(),
	source: z.enum(["seed", "user", "agent", "autodiscovery"]).optional(),
	confidence: z.enum(["verified", "inferred", "planned"]).optional(),
	hostId: id.optional(),
	serviceId: id.optional(),
});

const archive = z.strictObject({
	version: z.literal(1),
	inventory,
	facts: z.array(fact),
});

export type KnowledgeArchive = z.infer<typeof archive>;

/** The same portable shape is used for seed files, exports, and merges. */
export function parseKnowledgeArchive(input: unknown): KnowledgeArchive {
	assertSafeKnowledge(input);
	const parsed = archive.safeParse(input);
	if (!parsed.success) throw new KnowledgeValidationError();
	return parsed.data;
}
