import { ProviderError } from "./provider-fetch.server";

export const DOCKER_RESTART_TOKEN_CONFLICT =
	"ANCHARR_DOCKER_RESTART_TOKEN must differ from every token or identity saved for Docker or plaintext providers";

/**
 * Whether a saved provider token equals or carries the configured restart token.
 * A saved provider key may travel over plain HTTP, so it must not carry the restart key
 * in any form: a header drops spaces around it, a scheme may precede it, and trailing "="
 * padding is no secret.
 */
export function dockerRestartTokenConflict(
	readToken: string | undefined,
	restartToken = process.env.ANCHARR_DOCKER_RESTART_TOKEN,
): string | null {
	if (!readToken) return null;
	const configured = restartToken?.trim();
	if (!configured) return null;
	const secret = configured.replace(/=+$/, "");
	if (!secret) return null;
	return readToken.includes(secret) ? DOCKER_RESTART_TOKEN_CONFLICT : null;
}

/** Check both credential fields before a saved provider can expose the restart key. */
export function dockerRestartCredentialsConflict(
	credentials: { token?: string; identity?: string },
	restartToken?: string,
): string | null {
	return (
		dockerRestartTokenConflict(credentials.token, restartToken) ??
		dockerRestartTokenConflict(credentials.identity, restartToken)
	);
}

/** Refuse a Docker read-only token that equals or contains ANCHARR_DOCKER_RESTART_TOKEN. */
export function assertDistinctDockerReadToken(
	readToken: string | undefined,
	restartToken = process.env.ANCHARR_DOCKER_RESTART_TOKEN,
): void {
	const conflict = dockerRestartTokenConflict(readToken, restartToken);
	if (conflict) throw new ProviderError(409, conflict);
}
