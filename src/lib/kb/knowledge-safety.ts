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
