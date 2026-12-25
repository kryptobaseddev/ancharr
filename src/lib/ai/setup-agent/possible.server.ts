import { type Driver, drivers } from "#/lib/adapters/providers";
import { fingerprintById } from "#/lib/discovery/fingerprints";
import { requestPhase, updateWork } from "./store.server";
import type { WorkItem } from "./types";

/** What the scan suggested but could not prove, as product names; empty when nothing did. */
export function possibleNames(work: WorkItem): string[] {
	return ((work.detail.possible as string[] | null) ?? []).flatMap(
		(id) => fingerprintById(id)?.label ?? [],
	);
}

/** The owner's yes cannot be confirmed there now, and another one would change nothing. */
export function onlyADevice(work: WorkItem): void {
	updateWork(work.id, {
		driver: null,
		detail: {
			service: null,
			needsCredential: false,
			ownerConfirmed: false,
			asDevice: true,
		},
	});
}

/**
 * The owner's yes could not be confirmed there. It may only have been down, so the suggestion
 * stands again and they can say yes once more.
 */
export function suggestAgain(work: WorkItem): void {
	const { suggested, service } = work.detail;
	onlyADevice(work);
	updateWork(work.id, {
		detail: { possible: suggested ?? (service ? [service] : null) },
	});
}

/**
 * The owner says what a not identified device is, from what the scan suggested. It is recorded and
 * connected like any other from here on. False when the scan never suggested it.
 */
export function confirmPossible(work: WorkItem, service: string): boolean {
	const suggested = (work.detail.possible as string[] | null) ?? [];
	const fingerprint = fingerprintById(service);
	if (!suggested.includes(service) || !fingerprint) return false;
	const driver = (drivers as readonly string[]).includes(service)
		? (service as Driver)
		: null;
	updateWork(work.id, {
		status: "open",
		driver,
		label: fingerprint.label,
		detail: {
			service,
			possible: null,
			suggested,
			needsCredential: fingerprint.needsCredential,
			ownerConfirmed: true,
			asDevice: false,
			// Recorded as a bare device so far: the service is added to it.
			hostId: null,
		},
	});
	requestPhase(work.runId, "connect");
	return true;
}
