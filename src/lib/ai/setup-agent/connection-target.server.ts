import {
	type ConnectionTarget,
	connectionTarget,
} from "#/lib/adapters/named-origin";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import type { Candidate } from "#/lib/discovery/types";
import { engineScope } from "./discovery.server";
import { listWork } from "./store.server";
import type { SetupRun, WorkItem } from "./types";

function asCandidate(work: WorkItem): Candidate | null {
	if (!work.ip || !work.port) return null;
	const { detail } = work;
	return {
		id: work.id,
		ip: work.ip,
		port: work.port,
		driver: work.driver,
		service: (detail.service as Candidate["service"]) ?? null,
		name: work.label,
		confidence: work.confidence,
		evidence: [],
		needsCredential: detail.needsCredential === true,
		scheme: detail.scheme === "https" ? "https" : "http",
		...(typeof detail.hostHeader === "string" && {
			hostHeader: detail.hostHeader,
		}),
		...(typeof detail.tlsKeySha256 === "string" && {
			tlsKeySha256: detail.tlsKeySha256,
		}),
	};
}

export const LOOK_PROVEN = "proven";

/**
 * A service only its owner identified, reached by a name. Its proxy may not say where the name
 * leads, so it gets no key until a look without one shows that it answers like that service.
 */
export function awaitsLook(work: WorkItem, target: ConnectionTarget): boolean {
	return (
		target.kind === "named" &&
		work.detail.ownerConfirmed === true &&
		work.detail.nameLook !== LOOK_PROVEN
	);
}

/**
 * Where a found service is connected. Key cards, credential slots and saved connections all ask
 * this, so a key is entered for exactly the place it is sent to. candidateId is a work item id:
 * another one when the service was found again directly, behind a proxy name.
 */
export function workTarget(run: SetupRun, work: WorkItem): ConnectionTarget {
	const candidate = asCandidate(work);
	if (!candidate)
		return { kind: "refused", reason: "The service has no address." };
	return connectionTarget(candidate, {
		candidates: listWork(run.id, "candidate").flatMap(
			(w) => (w.status === "skipped" ? null : asCandidate(w)) ?? [],
		),
		connections: listPublicProviders(),
		scope: engineScope(run, run.scope.ranges),
		now: new Date(),
	});
}
