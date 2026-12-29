import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { RemovedView, WatchedDevice } from "#/lib/curator/types";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import {
	builtinRoutines,
	type CustomCheck,
	composeBriefing,
	evaluateAll,
	storageProblems,
} from "#/lib/routines/catalog";
import type { CheckupSummary } from "#/lib/routines/checkup";
import { sampleProviders } from "#/lib/routines/sample";
import type { BriefingView } from "./briefing";

export interface RoutineRow {
	id: string;
	title: string;
	description: string;
	category: string;
	enabled: boolean;
	intervalMinutes: number;
	defaultIntervalMinutes: number;
	lastRunAt: string | null;
	nextAt: string | null;
	open: number;
	/** Its last run ended with an error. */
	failed?: boolean;
}

export interface RunRow {
	id: number;
	routine: string;
	trigger: string;
	startedAt: string;
	found: number;
	opened: number;
	resolved: number;
}

export interface RoutinesData {
	briefing: BriefingView;
	routines: RoutineRow[];
	checks: CustomCheck[];
	runs: RunRow[];
	/** Dated whole-home checkups, newest first. */
	checkups?: CheckupSummary[];
	canManage: boolean;
	/** For administrators: which devices are expected to be always on. */
	devices?: WatchedDevice[];
	removed?: RemovedView[];
}

export const routinesQueryRoot = ["routines"] as const;
/** Exact private routines cache key for one account. */
export const routinesQueryKey = (userId: string) =>
	[...routinesQueryRoot, userId] as const;

/** Load private routines with Query cancellation and scoped unauthorized handling. */
export async function requestRoutines(
	signal: AbortSignal,
	onUnauthorized: () => void,
): Promise<RoutinesData> {
	try {
		return await sessionRequest<RoutinesData>(
			"/api/routines",
			undefined,
			signal,
		);
	} catch (error) {
		if (error instanceof Response && error.status === 401 && !signal.aborted)
			onUnauthorized();
		throw error;
	}
}

/** Run the same routines in the browser over example data, so the sample briefing is real logic. */
export function sampleRoutines(
	archive: KnowledgeArchive,
	now = new Date(),
): RoutinesData {
	const state = {
		now,
		archive,
		providers: sampleProviders(archive, now),
		approvals: [
			{
				id: "sample-approval",
				action: "restart_container",
				target: "plex",
				expiresAt: new Date(now.getTime() + 12 * 60_000).toISOString(),
			},
		],
	};
	const results = evaluateAll(state);
	const findings = results.flatMap((result) => result.findings);
	const at = new Date(now.getTime() - 3 * 60_000).toISOString();
	return {
		briefing: {
			...composeBriefing(findings, storageProblems(state.providers, archive)),
			lastRunAt: at,
			approvals: state.approvals.length,
			routines: {
				enabled: builtinRoutines.length,
				total: builtinRoutines.length,
			},
		},
		routines: builtinRoutines.map((routine) => ({
			id: routine.id,
			title: routine.title,
			description: routine.description,
			category: routine.category,
			enabled: true,
			intervalMinutes: routine.defaultIntervalMinutes,
			defaultIntervalMinutes: routine.defaultIntervalMinutes,
			lastRunAt: at,
			nextAt: null,
			open: findings.filter((item) => item.routine === routine.id).length,
		})),
		checks: [],
		runs: [],
		canManage: false,
	};
}

export function useRoutines({
	userId,
	sample,
	archive,
	onUnauthorized,
}: {
	userId?: string;
	sample: boolean;
	archive: KnowledgeArchive;
	onUnauthorized: () => void;
}) {
	const queryClient = useQueryClient();
	const key = routinesQueryKey(userId ?? "anonymous");
	const query = useQuery({
		queryKey: key,
		enabled: !sample && !!userId,
		refetchInterval: 60_000,
		queryFn: ({ signal }) => requestRoutines(signal, onUnauthorized),
	});
	const sampleData = useMemo(
		() => (sample ? sampleRoutines(archive) : undefined),
		[sample, archive],
	);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();
	const writesDisabled = busy || (!sample && !online);
	async function send(command: Record<string, unknown>, done?: string) {
		if (sample || writesDisabled) return false;
		setBusy(true);
		setNotice("");
		try {
			await sessionRequest("/api/routines", command);
			if (done) setNotice(done);
			await queryClient.invalidateQueries({ queryKey: key, exact: true });
			return true;
		} catch (error) {
			if (error instanceof Response && error.status === 401) onUnauthorized();
			const message =
				error instanceof Response
					? (
							(await error.json().catch(() => null)) as {
								error?: string;
							} | null
						)?.error
					: undefined;
			setNotice(
				message ?? "That didn't work. Check the connection and try again.",
			);
			return false;
		} finally {
			setBusy(false);
		}
	}
	// Query forgets the error of a load that never gave data as soon as it fetches again. The
	// failure stays here until data arrives, so its notice and retry control are not taken away.
	const failed =
		!sample &&
		(query.isError || (query.data === undefined && query.errorUpdateCount > 0));
	return {
		data: sample ? sampleData : query.data,
		failed,
		/** The failed load is being fetched again. */
		retrying: failed && query.isFetching,
		busy: writesDisabled,
		notice,
		send,
	};
}
