import { z } from "zod";
import { dockerRestartTokenConflict } from "#/lib/adapters/docker-token.server";
import { ProviderError } from "#/lib/adapters/provider-fetch.server";
import type { Driver } from "#/lib/adapters/providers";
import {
	caddyRouteCredentialsConflict,
	listPublicProviders,
	openSavedConnection,
	type ProviderRegistryDeps,
	tailscaleTagCredentialsConflict,
} from "#/lib/adapters/registry.server";
import { arrServerLeads, type ConnectionLead } from "#/lib/discovery/seeds";
import { hasMasterKey, openSecret, sealSecret } from "#/lib/secrets.server";
import { workTarget } from "./connection-target.server";
import {
	answerQuestion,
	type CredentialSlot,
	createCredentialSlot,
	credentialSlotsFor,
	fillCredentialSlot,
	listWork,
	markCredentialUsed,
	readCredentialSlot,
	readQuestion,
	readRun,
	readWork,
	sealedCredential,
	updateWork,
} from "./store.server";

/**
 * Credentials by reference. The owner's secure card posts the value straight to the server,
 * which seals it and keeps only the envelope; the model, events, logs and knowledge only ever
 * see the reference id. Opening happens in one server call that saves a connection.
 */
export interface Credential {
	identity?: string;
	token?: string;
}

const purpose = (slotId: string) => `setup-credential:${slotId}`;
const credentialSchema = z.strictObject({
	identity: z.string().min(1).max(256).optional(),
	token: z.string().min(1).max(4096).optional(),
});

export class CredentialFailure extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export function requestCredentialSlot(input: {
	runId: string;
	workId: string;
	questionId: string | null;
	driver: Driver;
	baseUrl: string;
	tlsKeySha256: string | null;
	source?: "owner" | "service";
}): string {
	return createCredentialSlot({ ...input, source: input.source ?? "owner" });
}

/** Seal the owner's value for one slot of this run. The value is never stored in the clear. */
export function fillCredential(
	runId: string,
	slotId: string,
	value: unknown,
): { reference: string } {
	const slot = readCredentialSlot(slotId);
	if (!slot || slot.runId !== runId)
		throw new CredentialFailure(404, "Unknown credential request");
	const status = readRun(runId)?.status;
	if (
		status === "cancelled" ||
		status === "failed" ||
		status === "undoing" ||
		status === "undone"
	)
		throw new CredentialFailure(409, "This setup run has ended");
	if (slot.filled)
		throw new CredentialFailure(409, "This key was already provided");
	if (!hasMasterKey())
		throw new CredentialFailure(
			409,
			"Configure ANCHARR_MASTER_KEY on the hub before saving credentials",
		);
	const parsed = credentialSchema.safeParse(value);
	if (!parsed.success)
		throw new CredentialFailure(400, "Enter the key or password");
	if (slot.driver === "traefik") {
		const hasIdentity = Boolean(parsed.data.identity);
		const hasToken = Boolean(parsed.data.token);
		if (hasIdentity !== hasToken)
			throw new CredentialFailure(
				400,
				"Enter both username and password, or leave both blank",
			);
	} else if (!parsed.data.token) {
		throw new CredentialFailure(400, "Enter the key or password");
	}
	const conflict =
		(slot.driver === "docker"
			? (dockerRestartTokenConflict(parsed.data.token) ??
				caddyRouteCredentialsConflict(parsed.data))
			: null) ?? tailscaleTagCredentialsConflict(parsed.data);
	if (conflict) throw new CredentialFailure(409, conflict);
	if (
		!fillCredentialSlot(
			slotId,
			sealSecret(JSON.stringify(parsed.data), purpose(slotId)),
		)
	)
		throw new CredentialFailure(409, "This key was already provided");
	if (slot.questionId)
		answerQuestion(slot.questionId, { choice: "provided", text: slotId });
	return { reference: slotId };
}

/**
 * Server-only: open a reference for exactly the origin it was requested for. A reference for a
 * different run, driver or origin never opens, so a key cannot be sent anywhere the owner was
 * not shown on the card. The result carries the certificate key that card showed: the connection
 * is pinned to it, not to what a later scan saw, because only the request itself can tell a
 * renewed certificate from another device.
 */
export function openCredential(
	runId: string,
	slotId: string,
	target: { driver: Driver; baseUrl: string; tlsKeySha256?: string | null },
): Credential & Pick<CredentialSlot, "tlsKeySha256"> {
	const slot = readCredentialSlot(slotId);
	if (
		!slot ||
		slot.runId !== runId ||
		slot.driver !== target.driver ||
		slot.baseUrl !== target.baseUrl ||
		(target.tlsKeySha256 !== undefined &&
			slot.tlsKeySha256 !== target.tlsKeySha256)
	)
		throw new CredentialFailure(
			403,
			"Credential reference does not match this target",
		);
	const sealed = sealedCredential(slotId);
	if (!sealed)
		throw new CredentialFailure(
			409,
			"Waiting for the owner to provide this key",
		);
	const value = credentialSchema.parse(
		JSON.parse(openSecret(sealed, purpose(slotId))),
	);
	markCredentialUsed(slotId);
	return { ...value, tlsKeySha256: slot.tlsKeySha256 };
}

/**
 * The newest filled slot for a work item that was made for exactly this origin, if the owner (or a
 * consented service read) provided one. With a certificate key, only a slot for that key matches.
 */
export function filledSlotFor(
	runId: string,
	workId: string,
	target?: { baseUrl: string; tlsKeySha256?: string | null },
): string | null {
	return (
		credentialSlotsFor(runId, workId)
			.reverse()
			.find(
				(s) =>
					s.filled &&
					(!target ||
						(s.baseUrl === target.baseUrl &&
							(target.tlsKeySha256 === undefined ||
								s.tlsKeySha256 === target.tlsKeySha256))),
			)?.id ?? null
	);
}

/**
 * The newest filled, not-yet-used slot for a work item and origin. Used when retrying a saved
 * connection after the owner supplies a new credential.
 */
export function unusedFilledSlotFor(
	runId: string,
	workId: string,
	target?: { baseUrl: string; tlsKeySha256?: string | null },
): string | null {
	return (
		credentialSlotsFor(runId, workId)
			.reverse()
			.find(
				(s) =>
					s.filled &&
					!s.used &&
					(!target ||
						(s.baseUrl === target.baseUrl &&
							(target.tlsKeySha256 === undefined ||
								s.tlsKeySha256 === target.tlsKeySha256))),
			)?.id ?? null
	);
}

/**
 * Every secret this run holds, for refusing tool input that would copy one into knowledge or
 * events. Server-only and never returned.
 */
export function runSecrets(runId: string): string[] {
	const values: string[] = [];
	for (const work of listWork(runId))
		for (const slot of credentialSlotsFor(runId, work.id)) {
			const sealed = sealedCredential(slot.id);
			if (!sealed) continue;
			try {
				const value = credentialSchema.parse(
					JSON.parse(openSecret(sealed, purpose(slot.id))),
				);
				if (value.token) values.push(value.token);
				if (value.identity) values.push(value.identity);
			} catch {
				// An unreadable envelope cannot leak; skip it.
			}
		}
	return values.filter((value) => value.length >= 6);
}

const arrServer = z.looseObject({
	hostname: z.string().max(255),
	port: z.number().int().min(1).max(65535),
	useSsl: z.boolean().optional(),
	apiKey: z.string().min(16).max(256),
});

/**
 * With the owner's explicit consent only: read Radarr and Sonarr keys from a saved Overseerr
 * connection. Overseerr's published OpenAPI schema lists apiKey on RadarrSettings and
 * SonarrSettings behind its API key; this was not yet confirmed against a live instance, so a
 * key read here is used only to fill a slot for the exact host and port Overseerr names.
 */
export async function readArrKeysFromOverseerr(input: {
	runId: string;
	consentQuestionId: string;
	overseerrProviderId: string;
	deps?: Pick<ProviderRegistryDeps, "fetchImpl" | "reach">;
}): Promise<{ filled: number; leads: ConnectionLead[] }> {
	const consent = readQuestion(input.consentQuestionId);
	// The consent names one Overseerr connection; it does not cover another one.
	const consentFor = consent?.workId ? readWork(consent.workId) : null;
	if (
		!consent ||
		consent.runId !== input.runId ||
		consent.kind !== "consent" ||
		consent.answer?.choice !== "allow" ||
		consentFor?.runId !== input.runId ||
		consentFor.detail.providerId !== input.overseerrProviderId
	)
		throw new CredentialFailure(
			403,
			"The owner has not allowed reading keys from Overseerr",
		);
	const { providerId } = consentFor.detail;
	if (
		!listPublicProviders().some(
			(p) => p.id === providerId && p.driver === "overseerr",
		)
	)
		throw new CredentialFailure(404, "Overseerr is not connected");
	const { credentials, request } = openSavedConnection(
		input.overseerrProviderId,
		input.deps,
	);
	if (!credentials.token)
		throw new CredentialFailure(409, "Overseerr has no saved key");
	const run = readRun(input.runId);
	if (!run) throw new CredentialFailure(404, "Unknown setup run");
	let filled = 0;
	let answers = 0;
	const leads: ConnectionLead[] = [];
	for (const driver of ["radarr", "sonarr"] as const) {
		const settings = await request(`/api/v1/settings/${driver}`, {
			headers: { "X-Api-Key": credentials.token },
		}).catch((error: unknown) => {
			// One list Overseerr does not give is left out; a refused connection is not.
			if (error instanceof ProviderError && error.status === 502) return null;
			throw error;
		});
		if (settings === null) continue;
		answers++;
		leads.push(...arrServerLeads(driver, settings, input.overseerrProviderId));
		const servers = z.array(arrServer).max(20).safeParse(settings);
		if (!servers.success) continue;
		for (const server of servers.data) {
			const work = listWork(input.runId, "candidate").find(
				(w) =>
					w.driver === driver &&
					!w.detail.hostHeader &&
					w.ip === server.hostname &&
					w.port === server.port,
			);
			if (!work || filledSlotFor(input.runId, work.id)) continue;
			const scheme = server.useSsl ? "https" : "http";
			// Overseerr reaches it over another scheme than Ancharr found: the owner decides on the card.
			if (scheme !== (work.detail.scheme === "https" ? "https" : "http")) {
				updateWork(work.id, { detail: { overseerrScheme: scheme } });
				continue;
			}
			const target = workTarget(run, work);
			if (target.kind === "refused") continue;
			if (tailscaleTagCredentialsConflict({ token: server.apiKey })) continue;
			const slotId = requestCredentialSlot({
				runId: input.runId,
				workId: work.id,
				questionId: null,
				driver,
				baseUrl: target.baseUrl,
				tlsKeySha256: target.pin?.tlsKeySha256 ?? null,
				source: "service",
			});
			if (
				fillCredentialSlot(
					slotId,
					sealSecret(JSON.stringify({ token: server.apiKey }), purpose(slotId)),
				)
			)
				filled++;
		}
	}
	if (!answers) throw new CredentialFailure(502, "Overseerr did not answer");
	return { filled, leads };
}
