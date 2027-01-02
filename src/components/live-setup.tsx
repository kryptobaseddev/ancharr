import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type ReactElement,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import {
	beginPrivateSnapshotRead,
	isPrivateWriteCurrent,
} from "#/lib/offline-snapshot";
import { OFFLINE_WRITE_MESSAGE, useOnlineStatus } from "#/lib/offline-status";
import { SessionChangedError } from "#/lib/owner-request";
import { catalogQuery, providersQueryKey } from "./connections";
import type { Send } from "./live-setup-cards";
import { isOver } from "./live-setup-model";
import { EarlierSetups, undoSummary } from "./live-setup-report";
import { RunScreen } from "./live-setup-run";
import {
	ModelSection,
	type StartCommand,
	type StartFailure,
	StartForm,
} from "./live-setup-start";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { routinesQueryKey } from "./routines";
import {
	isUnreachable,
	mergeView,
	refusal,
	type SetupCommand,
	type SetupReply,
	type SetupSnapshot,
	sendSetup,
	setupQuery,
	setupQueryKey,
} from "./setup-agent-client";
import { Button } from "./ui/button";

const unreachable =
	"Could not reach the hub, so this may not have been saved. Try again.";

/** Live setup: start, watch, answer, and undo. The run itself lives on the hub. */
export default function LiveSetup({
	userId,
	saving,
	onFinish,
	onUnauthorized,
	exits,
}: {
	userId: string;
	saving: boolean;
	onFinish: () => void;
	onUnauthorized: () => void;
	/** Ways out of setup: by hand, or later. */
	exits: ReactNode;
}): ReactElement {
	const cache = useQueryClient();
	const [again, setAgain] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();
	/** An earlier setup the owner opened; without one, the latest is on screen. */
	const [earlier, setEarlier] = useState<string>();
	const latestKey = setupQueryKey(userId);
	const latest = useQuery(
		setupQuery(userId, () => cache.getQueryData<SetupSnapshot>(latestKey)),
	);
	const one = useQuery({
		...setupQuery(
			userId,
			() => cache.getQueryData<SetupSnapshot>(setupQueryKey(userId, earlier)),
			earlier,
		),
		enabled: earlier !== undefined,
	});
	const query = earlier ? one : latest;
	const catalog = useQuery(catalogQuery(userId));
	const view = query.data?.view ?? null;

	const expired = query.error instanceof Response && query.error.status === 401;
	useEffect(() => {
		if (expired) onUnauthorized();
	}, [expired, onUnauthorized]);

	// The rest of the hub shows what setup records, so refresh it as changes land.
	const recorded = view?.changes
		.map((change) => `${change.id}:${change.status}`)
		.join();
	const seen = useRef(recorded);
	useEffect(() => {
		if (recorded === undefined || seen.current === recorded) return;
		seen.current = recorded;
		for (const queryKey of [
			workspaceSnapshotQuery(userId).queryKey,
			providersQueryKey(userId),
			routinesQueryKey(userId),
		])
			void cache.invalidateQueries({ queryKey });
	}, [recorded, cache, userId]);

	/** Send a command and show the reply at once; an older poll must not overwrite it. */
	const post = useCallback(
		async (command: SetupCommand): Promise<SetupReply> => {
			const writeToken = beginPrivateSnapshotRead(userId);
			const queryKey = setupQueryKey(userId, earlier);
			await cache.cancelQueries({ queryKey });
			if (!isPrivateWriteCurrent(writeToken)) throw new SessionChangedError();
			try {
				const reply = await sendSetup(command, writeToken);
				cache.setQueryData<SetupSnapshot>(queryKey, (current) => ({
					suggestedRange: null,
					excludedRanges: [],
					...current,
					view: mergeView(current?.view, reply.view),
				}));
				return reply;
			} catch (reason) {
				if (reason instanceof Response && reason.status === 401)
					onUnauthorized();
				// The hub may have acted before the reply was lost, so read its state again.
				if (isPrivateWriteCurrent(writeToken))
					void cache.invalidateQueries({ queryKey });
				throw reason;
			}
		},
		[cache, userId, earlier, onUnauthorized],
	);

	const send: Send = async (command) => {
		if (!online) return OFFLINE_WRITE_MESSAGE;
		setError("");
		setNotice("");
		try {
			const reply = await post(command);
			setNotice(reply.notice ?? "");
			return null;
		} catch (reason) {
			const message = (await refusal(reason))?.error ?? unreachable;
			// Cards show their own errors; run controls have no other place for one.
			if (["pause", "resume", "cancel", "budget"].includes(command.op))
				setError(message);
			return message;
		}
	};

	async function start(command: StartCommand): Promise<StartFailure | null> {
		if (!online) return { error: OFFLINE_WRITE_MESSAGE };
		try {
			await post(command);
			// Starting approved the ranges.
			void cache.invalidateQueries({ queryKey: providersQueryKey(userId) });
			setAgain(false);
			return null;
		} catch (reason) {
			return (await refusal(reason)) ?? { error: unreachable };
		}
	}

	async function undo(changeId?: string): Promise<string> {
		if (!online) return OFFLINE_WRITE_MESSAGE;
		if (!view) return "";
		try {
			const { report } = await post({
				op: "undo",
				runId: view.run.id,
				...(changeId && { changeId }),
			});
			// The list of setups shows this run's result too.
			if (earlier)
				void cache.invalidateQueries({ queryKey: latestKey, exact: true });
			return report ? undoSummary(report) : "Undo finished.";
		} catch (reason) {
			return (await refusal(reason))?.error ?? unreachable;
		}
	}

	const back = (
		<Button
			type="button"
			variant="outline"
			className="min-h-11"
			onClick={() => setEarlier(undefined)}
		>
			Back to the latest setup
		</Button>
	);
	const others = (
		<EarlierSetups
			runs={(latest.data?.runs ?? []).filter(
				(run) => run.id !== view?.run.id || again,
			)}
			onOpen={(id) => {
				setError("");
				setNotice("");
				setAgain(false);
				// The latest one is on screen without being asked for by name.
				setEarlier(id === latest.data?.view?.run.id ? undefined : id);
			}}
		/>
	);

	if (!query.data)
		return (
			<section
				className="hub-card space-y-3"
				aria-busy={!query.isError && online}
			>
				<h1 className="hub-title">Set up your network</h1>
				<OfflineReadOnlyNotice message="Live setup scans and changes are disabled while offline." />
				{query.isError ? (
					<>
						<p role="alert" className="text-sm text-(--ancharr-warning)">
							{isUnreachable(query.error)
								? "The hub cannot be reached. Check that it is running and that you are on its network, then try again."
								: "The hub answered, but could not load setup. Check hub health, then try again."}
						</p>
						<Button
							type="button"
							className="min-h-11"
							onClick={() => void query.refetch()}
						>
							Try again
						</Button>
					</>
				) : online ? (
					<output className="block text-sm">Loading setup…</output>
				) : (
					<p className="text-sm">You are offline. Reconnect to load setup.</p>
				)}
				{earlier && back}
				{/* Never behind the answer: setup by hand works without this status. */}
				<div className="flex flex-wrap gap-2">{exits}</div>
			</section>
		);

	// An active run always wins over Start, even one begun in another tab.
	if (view && !(again && isOver(view.run)))
		return (
			<>
				<OfflineReadOnlyNotice message="Live setup controls and undo actions are disabled while offline." />
				<RunScreen
					// Another run starts from its own notices and typed names.
					key={view.run.id}
					view={view}
					lostAt={query.isError ? query.dataUpdatedAt : undefined}
					hubError={query.isError && !isUnreachable(query.error)}
					error={error}
					notice={notice}
					send={send}
					undo={undo}
					onRetry={() => void query.refetch()}
					actions={
						earlier ? (
							back
						) : (
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									className="min-h-11"
									aria-disabled={saving}
									onClick={() => {
										if (!saving) onFinish();
									}}
								>
									Finish and go to Overview
								</Button>
								<Button
									type="button"
									variant="outline"
									className="min-h-11"
									onClick={() => setAgain(true)}
								>
									Run setup again
								</Button>
							</div>
						)
					}
				/>
				{others}
			</>
		);

	return (
		<>
			<StartForm
				suggestedRange={query.data.suggestedRange}
				excludedRanges={query.data.excludedRanges}
				preferredPace={query.data.preferredPace}
				model={<ModelSection userId={userId} onUnauthorized={onUnauthorized} />}
				exits={
					<>
						{exits}
						{view && (
							<Button
								type="button"
								variant="ghost"
								className="min-h-11"
								onClick={() => setAgain(false)}
							>
								Back to the last report
							</Button>
						)}
					</>
				}
				neverContacted={(catalog.data?.exceptions ?? []).map(
					({ cidr }) => cidr,
				)}
				takeFocus={again}
				start={start}
			/>
			{others}
		</>
	);
}
