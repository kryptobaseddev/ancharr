import type { ByokConfig } from "./provider.server";
import {
	type ByokProvider,
	type CheckCause,
	chatUnavailable,
	checkCauseMessage,
} from "./settings";

/** A provider failure reduced to a fixed cause; provider text never leaves this module. */
export class ProviderFailure extends Error {
	constructor(readonly cause: CheckCause) {
		super(cause);
	}
}

function field(error: unknown, key: string): unknown {
	return error && typeof error === "object"
		? Reflect.get(error, key)
		: undefined;
}

function body(error: unknown): unknown {
	const message = field(error, "message");
	if (typeof message !== "string" || !message.startsWith("{")) return undefined;
	try {
		return JSON.parse(message) as unknown;
	} catch {
		return undefined;
	}
}

function status(error: unknown): number | undefined {
	const raw = field(error, "rawEvent");
	const value =
		field(error, "status") ??
		field(error, "statusCode") ??
		field(raw, "code") ??
		field(field(body(error), "error"), "code") ??
		field(error, "code");
	if (typeof value === "number") return value;
	if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
}

function code(error: unknown): unknown {
	const raw = field(error, "rawEvent");
	return (
		field(error, "code") ??
		field(raw, "code") ??
		field(field(raw, "error"), "code") ??
		field(field(body(error), "error"), "code")
	);
}

function errorType(error: unknown): unknown {
	const raw = field(error, "rawEvent");
	const serialized = raw && JSON.stringify(raw);
	const nestedType =
		typeof serialized === "string"
			? /"type":"([^"]+)"/.exec(serialized)?.[1]
			: undefined;
	const parsed = body(error);
	return (
		field(error, "errorType") ??
		field(raw, "status") ??
		field(field(parsed, "error"), "type") ??
		field(parsed, "type") ??
		nestedType ??
		field(raw, "type")
	);
}

function unreachable(provider: ByokProvider | undefined): CheckCause {
	return provider === "ollama" ? "ollama-down" : "unreachable";
}

/** Shared setup/chat classification for SDK errors, run-error chunks, and connection failures. */
export function providerFailureCause(
	error: unknown,
	provider?: ByokProvider,
): CheckCause | undefined {
	if (error instanceof ProviderFailure) return error.cause;
	const http = status(error);
	const reason = code(error);
	const raw = field(error, "rawEvent");
	const type =
		errorType(error) ??
		(raw && JSON.stringify(raw).includes("rate_limit_error")
			? "rate_limit_error"
			: undefined);
	const message = field(error, "message");
	if (
		typeof message === "string" &&
		/exceeded your current quota.*billing/i.test(message) &&
		/retry in|perminute/i.test(message)
	)
		return "rate-limited";
	if (
		http === 401 ||
		reason === "invalid_api_key" ||
		type === "UNAUTHENTICATED" ||
		(typeof message === "string" && message.includes("API_KEY_INVALID"))
	)
		return "invalid-key";
	if (
		http === 402 ||
		reason === "insufficient_quota" ||
		reason === "billing_hard_limit_reached" ||
		reason === "credit_balance_too_low" ||
		(typeof message === "string" &&
			/credit balance is too low|insufficient (credit|quota)|exceeded your current quota.*billing/i.test(
				message,
			))
	)
		return "no-credit";
	if (
		http === 403 ||
		reason === "permission_error" ||
		reason === "access_denied" ||
		type === "PERMISSION_DENIED"
	)
		return "model-access";
	if (
		http === 404 ||
		http === 410 ||
		reason === "model_not_found" ||
		reason === "not_found_error" ||
		type === "NOT_FOUND" ||
		(provider === "ollama" &&
			typeof message === "string" &&
			/model.*not found|\b404\b/i.test(message))
	)
		return provider === "ollama" ? "ollama-model-missing" : "model-unavailable";
	if (
		provider === "ollama" &&
		typeof message === "string" &&
		/out of memory|requires more system memory.*than is available|process (has )?terminated|crash|runner.*( exited| died)/i.test(
			message,
		)
	)
		return "ollama-crashed";
	if (
		provider === "ollama" &&
		typeof message === "string" &&
		/does not support tools|tool.*not supported/i.test(message)
	)
		return "ollama-tools";
	if (
		http === 429 ||
		reason === "rate_limit_exceeded" ||
		reason === "rate_limit_error" ||
		type === "rate_limit_exceeded" ||
		type === "rate_limit_error" ||
		type === "RESOURCE_EXHAUSTED"
	)
		return "rate-limited";
	// Ollama itself answered, so it is running.
	if (provider === "ollama" && (http === 500 || http === 503)) return undefined;
	if (
		http === 408 ||
		(typeof http === "number" && http >= 500) ||
		type === "overloaded_error" ||
		type === "UNAVAILABLE" ||
		type === "DEADLINE_EXCEEDED"
	)
		return unreachable(provider);
	const name = field(error, "name");
	const networkCode = reason ?? field(field(error, "cause"), "code");
	if (
		name === "APIConnectionError" ||
		name === "APIConnectionTimeoutError" ||
		networkCode === "ECONNREFUSED" ||
		networkCode === "ECONNRESET" ||
		networkCode === "ENOTFOUND" ||
		networkCode === "ETIMEDOUT" ||
		networkCode === "UND_ERR_CONNECT_TIMEOUT" ||
		(typeof message === "string" &&
			/^(fetch failed|failed to fetch|networkerror when attempting to fetch resource\.|the internet connection appears to be offline\.|network request failed|connection (error|timeout)\.?)$/i.test(
				message,
			))
	)
		return unreachable(provider);
}

export function providerFailureMessage(
	error: unknown,
	config: ByokConfig,
): string {
	const cause = providerFailureCause(error, config.provider);
	return cause ? checkCauseMessage(cause, config) : chatUnavailable;
}
