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
	customCheckPrerequisite,
	evaluateAll,
	type RoutinePrerequisite,
	routinePrerequisite,
	storageProblems,
} from "#/lib/routines/catalog";
import {
	buildCheckup,
	type Checkup,
	type CheckupHistory,
	type CheckupSummary,
} from "#/lib/routines/checkup";
import { buildReview, type HubReview } from "#/lib/routines/review";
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
	/** External integration or scope prerequisite, when required. */
	prerequisite?: RoutinePrerequisite;
}

export interface CustomCheckRow extends CustomCheck {
	prerequisite?: RoutinePrerequisite;
	open?: number;
	/** Marks read-only fake sample checks in sample mode. */
	sample?: boolean;
}

export interface RunRow {
	id: number;
	routine: string;
	trigger: string;
	startedAt: string;
	durationMs?: number;
	found: number;
	opened: number;
	resolved: number;
	ok?: boolean;
}

export interface RoutinesData {
	briefing: BriefingView;
	routines: RoutineRow[];
	checks: CustomCheckRow[];
	runs: RunRow[];
	/** What needs a person, for the strip on Overview and the Review page. */
	review?: HubReview;
	/** Where the latest first page of checkups ended, even one with no readable row. */
	checkupsHeadCursor?: string | null;
	/** The checkup of the example data. */
	exampleCheckup?: Checkup;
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

const sampleCustomChecks: readonly CustomCheck[] = [
	{
		id: "sample-check-containers",
		title: "Example: Stopped media container",
		severity: "warning",
		enabled: true,
		match: { driver: "docker", kind: "container" },
		when: { field: "status", op: "not-equals", value: "running" },
	},
	{
		id: "sample-check-home-assistant",
		title: "Example: Living room scene check",
		severity: "info",
		enabled: true,
		match: { driver: "home-assistant", kind: "scene" },
		when: { field: "status", op: "not-equals", value: "available" },
	},
];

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
	const runs: RunRow[] = results.map((result, index) => ({
		id: index + 1,
		routine: result.routine,
		trigger: "scheduled",
		startedAt: new Date(now.getTime() - (3 + index * 2) * 60_000).toISOString(),
		durationMs: 12 + index * 3,
		found: result.findings.length,
		opened: result.findings.length,
		resolved: 0,
		ok: true,
	}));
	const briefing = {
		...composeBriefing(
			findings,
			storageProblems(state.providers, archive),
			[],
			state.approvals.length,
		),
		lastRunAt: at,
		approvals: state.approvals.length,
		routines: {
			enabled: builtinRoutines.length,
			total: builtinRoutines.length,
		},
	};
	// The same builders as on the server, over the example records.
	const known = findings.map((finding) => ({
		...finding,
		status: "open" as const,
		firstSeen: at,
		lastSeen: at,
	}));
	const counts = { critical: 0, warning: 0, info: 0 };
	for (const { severity } of known) counts[severity]++;
	const ran = {
		enabled: true,
		doneAt: new Date(at),
		staleAfterMs: 3_600_000,
	};
	const exampleCheckup: Checkup = {
		id: "sample-checkup",
		startedAt: at,
		...buildCheckup({
			now,
			providers: state.providers,
			archive,
			findings: known,
			counts,
			itemFindings: known.filter(({ subject }) => subject.type === "item"),
			checks: builtinRoutines.map(({ title }) => ({
				title,
				enabled: true,
				finished: true,
			})),
			network: { ...ran, ranges: 1, lastLookAt: ran.doneAt },
			scan: { ...ran, newestRangeAt: null },
			upkeep: ran,
			seenOpenAt: () => at,
			setup: null,
			lastRunAt: () => ran.doneAt,
			checksAt: ran.doneAt,
		}),
	};
	const { id, startedAt, status, headline } = exampleCheckup;
	return {
		briefing,
		review: buildReview({
			now,
			briefing,
			report: exampleCheckup,
			findings: known,
			resolved: [],
			providers: state.providers,
			routines: builtinRoutines.map(({ id, title }) => ({
				id,
				title,
				enabled: true,
			})),
			approvals: state.approvals,
			questions: [],
			setupQuestions: 0,
			checkups: [{ id, startedAt, status, headline }],
		}),
		exampleCheckup,
		routines: builtinRoutines.map((routine) => {
			const prerequisite = routinePrerequisite(routine.id, state.providers);
			return {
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
				...(prerequisite && { prerequisite }),
			};
		}),
		checks: sampleCustomChecks.map((check) => ({
			...check,
			prerequisite: customCheckPrerequisite(check, state.providers),
			open: 0,
			sample: true,
		})),
		runs,
		canManage: false,
	};
}

function mergeCheckups(
	...pages: readonly (readonly CheckupSummary[])[]
): CheckupSummary[] {
	const rows = new Map<string, CheckupSummary>();
	for (const page of pages) for (const row of page) rows.set(row.id, row);
	return [...rows.values()].sort(
		(a, b) =>
			b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id),
	);
}

/** A refetch reads the first page only, so the older pages a person loaded are kept under it. */
function mergeRefreshedHistory(
	current: RoutinesData | undefined,
	fresh: RoutinesData,
): RoutinesData {
	const review = fresh.review;
	if (!review) return fresh;
	const headCursor = review.checkupsCursor ?? null;
	const next = { ...fresh, checkupsHeadCursor: headCursor };
	const known = current?.review;
	if (!known || headCursor === null) return next;
	const lastFresh = review.checkups.at(-1);
	const contiguous =
		current.checkupsHeadCursor === headCursor ||
		(lastFresh && known.checkups.some(({ id }) => id === lastFresh.id));
	return {
		...next,
		review: {
			...review,
			checkups: mergeCheckups(known.checkups, review.checkups),
			checkupsCursor:
				contiguous && known.checkupsCursor !== undefined
					? known.checkupsCursor
					: headCursor,
		},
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
		queryFn: async ({ signal }) => {
			const fresh = await requestRoutines(signal, onUnauthorized);
			return mergeRefreshedHistory(
				queryClient.getQueryData<RoutinesData>(key),
				fresh,
			);
		},
	});
	const sampleData = useMemo(
		() => (sample ? sampleRoutines(archive) : undefined),
		[sample, archive],
	);
	const [busy, setBusy] = useState(false);
	const [historyBusy, setHistoryBusy] = useState(false);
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
	async function loadMoreCheckups() {
		const cursor =
			queryClient.getQueryData<RoutinesData>(key)?.review?.checkupsCursor;
		if (sample || !cursor || historyBusy) return;
		setHistoryBusy(true);
		setNotice("");
		try {
			const page = await sessionRequest<CheckupHistory>(
				`/api/routines?checkupCursor=${encodeURIComponent(cursor)}`,
			);
			queryClient.setQueryData<RoutinesData>(key, (current) =>
				current?.review
					? {
							...current,
							review: {
								...current.review,
								checkups: mergeCheckups(current.review.checkups, page.checkups),
								checkupsCursor:
									current.review.checkupsCursor === cursor
										? page.nextCursor
										: current.review.checkupsCursor,
							},
						}
					: current,
			);
		} catch (error) {
			if (error instanceof Response && error.status === 401) onUnauthorized();
			setNotice(
				"Older checkups could not load. Check the connection and try again.",
			);
		} finally {
			setHistoryBusy(false);
		}
	}
	function retry() {
		if (sample) return;
		void queryClient.refetchQueries({ queryKey: key, exact: true });
	}
	// Query forgets the error of a load that never gave data as soon as it fetches again. The
	// failure stays here until data arrives, so its notice and retry control are not taken away.
	const failed =
		!sample &&
		(query.isError || (query.data === undefined && query.errorUpdateCount > 0));
	return {
		data: sample ? sampleData : query.data,
		loading: !sample && query.isPending && !failed,
		failed,
		/** The failed load is being fetched again. */
		retrying: failed && query.isFetching,
		busy: writesDisabled,
		historyBusy,
		notice,
		send,
		loadMoreCheckups,
		retry,
	};
}
