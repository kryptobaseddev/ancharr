import { driverLabels } from "#/lib/adapters/providers";
import { NotApproved } from "#/lib/discovery/scope";
import { LookRefused } from "#/lib/discovery/store.server";
import type { DiscoveryResult, FingerprintId } from "#/lib/discovery/types";
import { LOOK_PROVEN } from "./connection-target.server";
import { storedProbe } from "./discovery.server";
import { onlyADevice, suggestAgain } from "./possible.server";
import { updateWork } from "./store.server";
import { recordResult, type ToolContext } from "./tools.server";
import type { WorkItem } from "./types";

/**
 * Take that look, one for each yes of the owner: it counts as knowing where this one name leads,
 * for this one service. Returns why the service is not connected, or null when it may be. Without
 * a proof the yes is used up, and the owner can give it again unless the look was refused.
 */
export async function lookBehindProxy(
	ctx: ToolContext,
	work: WorkItem,
): Promise<string | null> {
	const { hostHeader, service, discoveryRun, candidateId } = work.detail;
	const refused = `Ancharr did not look at ${hostHeader}, because its proxy may lead to an address you told it never to contact. You can add it under Connections.`;
	const run = String(discoveryRun ?? "");
	let result: DiscoveryResult | null = null;
	if (run && candidateId)
		try {
			result = await (ctx.deps.probe ?? storedProbe)(
				{
					runId: run,
					target: { candidateId: String(candidateId) },
					fingerprint: service as FingerprintId,
				},
				{
					signal: ctx.signal,
					ownerConfirmed: true,
					...(ctx.deps.transport && { transport: ctx.deps.transport }),
				},
			);
		} catch (error) {
			// The owner withdrew the range: the run waits for them. Anything else proves nothing.
			if (error instanceof NotApproved) throw error;
			if (error instanceof LookRefused) {
				onlyADevice(work);
				return refused;
			}
		}
	ctx.signal.throwIfAborted();
	if (result) recordResult(ctx, result, run);
	if (
		result?.candidates.some(
			(c) =>
				c.hostHeader === hostHeader &&
				c.service === service &&
				!c.possible?.length,
		)
	) {
		updateWork(work.id, { detail: { nameLook: LOOK_PROVEN } });
		return null;
	}
	const label = work.driver ? driverLabels[work.driver] : work.label;
	suggestAgain(work);
	return `Ancharr could not confirm ${label} at ${hostHeader}. Try again if it was off, or add it under Connections.`;
}
