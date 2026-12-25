import { listPublicProviders } from "#/lib/adapters/registry.server";
import { connectionAddress, nameCovers } from "#/lib/discovery/seeds";
import { getDiscoveryRun } from "#/lib/discovery/store.server";
import type { Candidate, DiscoveryResult } from "#/lib/discovery/types";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import { readKnowledgeSnapshotFromDb } from "#/lib/kb/engine.server";
import { routeNote } from "#/lib/topology/propose";
import { relationsOf } from "#/lib/topology/relations";
import type { FixProposal, TopologyInput } from "#/lib/topology/types";
import { buildView } from "#/lib/topology/view";
import type { PlanRequest } from "./plan.server";
import { isProxyPort } from "./published-ports.server";
import { discoveryRuns, viewRun } from "./store.server";
import type { RunView } from "./types";

function scans(runId: string): DiscoveryResult[] {
	return discoveryRuns(runId).flatMap((id) => getDiscoveryRun(id) ?? []);
}

/**
 * The home's own DNS servers that Ancharr reads: only they may know the names behind a proxy. An
 * address counts once a scan of this run saw its DNS port open, so a proxy in front never does.
 */
export function connectedResolvers(runId: string): string[] {
	const readable = listPublicProviders().filter(
		(p) =>
			(p.driver === "pihole" || p.driver === "technitium") && p.reading?.ok,
	);
	if (!readable.length) return [];
	const answers = new Set(
		scans(runId)
			.flatMap(({ observations }) => observations)
			.filter((o) => o.kind === "port-open" && o.port === 53)
			.map((o) => o.ip),
	);
	return readable.flatMap((p) => {
		const ip = connectionAddress(p);
		return ip && answers.has(ip) ? [ip] : [];
	});
}

/**
 * The names this run's scans met, and whether the last one looked at them. It does not when the
 * name or its proxy's target is outside the approved ranges, or has no address.
 */
export function namesMet(runId: string): ReadonlyMap<string, boolean> {
	const last = new Map<string, boolean>();
	for (const { leads } of scans(runId))
		for (const { host, probe, inScope } of leads)
			if (probe) last.set(host.text, probe !== "blocked" && inScope);
	return last;
}

/** Addresses this run's scans finished, so following a lead does not sweep them again. */
export function finishedHosts(runId: string): string[] {
	return [
		...new Set(
			scans(runId).flatMap(({ coverage }) => [
				...coverage.answered,
				...coverage.unanswered,
			]),
		),
	];
}

/**
 * The one address and port a proxy that Ancharr reads passes a name on to. Null when that is not
 * known, or when another proxy answers there.
 */
export function routeLeadsTo(
	runId: string,
): (name: string) => { ip: string; port: number } | null {
	const { routes } = buildView(topologyInput(runId));
	return (name) => {
		const exact = routes.filter((r) => r.names.includes(name));
		const ends = (
			exact.length
				? exact
				: routes.filter((r) => r.names.some((n) => nameCovers(n, name)))
		).flatMap((r) => r.endpoints);
		const [end] = ends;
		return end &&
			ends.every((e) => e.ip === end.ip && e.port === end.port) &&
			!isProxyPort(runId, end)
			? end
			: null;
	};
}

/**
 * What the topology rules judge for a setup run: the inventory, the connections with their
 * readings, and everything the run's own scans saw. Without a stored scan nothing is proven.
 */
export function topologyInput(runId: string): TopologyInput {
	const all = scans(runId);
	// A later look at the same place replaces the earlier one.
	const candidates = new Map<string, Candidate>();
	for (const candidate of all.flatMap((scan) => scan.candidates))
		candidates.set(
			`${candidate.ip}:${candidate.port}:${candidate.hostHeader ?? ""}`,
			candidate,
		);
	// Silence means something only inside the widest scan that finished.
	const widest = all
		.filter(({ run }) => run.status === "completed")
		.reduce<DiscoveryResult | undefined>(
			(best, scan) =>
				scan.coverage.total >= (best?.coverage.total ?? 0) ? scan : best,
			undefined,
		);
	return {
		snapshot: readKnowledgeSnapshotFromDb(),
		connections: listPublicProviders(),
		...(all.length > 0 && {
			discovery: {
				observations: all.flatMap((scan) => scan.observations),
				candidates: [...candidates.values()],
				leads: all.flatMap((scan) => scan.leads),
				...(widest && { run: widest.run }),
			},
		}),
		now: new Date(),
	};
}

/** A proposed fix as the plan takes it. The plan picks providers itself and previews the change. */
export function planRequest(fix: FixProposal): PlanRequest {
	if (fix.action === "tag_tailscale_nas")
		return { system: "tailscale", hostId: fix.input.hostId };
	const { proxy, targetType, targetId, label } = fix.input;
	return { system: proxy ? "proxy" : "dns", targetType, targetId, label };
}

function relations() {
	try {
		return relationsOf(readKnowledgeSnapshotFromDb(), listPublicProviders());
	} catch (error) {
		// The run says itself that knowledge cannot open; its screen must still load.
		if (error instanceof KnowledgeUnavailable) return [];
		throw error;
	}
}

/** The run as its screen shows it, with the lines of the network map. */
export function runView(runId: string, after = 0): RunView | null {
	const view = viewRun(runId, after);
	if (!view) return null;
	const services = new Map(
		view.work.map((w) => [w.detail.serviceId, w.detail.service]),
	);
	const plans = view.plans.map((item) => {
		const { targetId } = (item.input ?? {}) as { targetId?: unknown };
		const service = targetId && services.get(targetId);
		const note = typeof service === "string" ? routeNote(service) : undefined;
		return note ? { ...item, note } : item;
	});
	// What undo compares stays on the server.
	const changes = view.changes.map((change) => {
		const after = change.after as Record<string, unknown> | null;
		if (!after || typeof after !== "object" || !("print" in after))
			return change;
		const { print: _print, ...shown } = after;
		return { ...change, after: shown };
	});
	return { ...view, plans, changes, relations: relations() };
}
