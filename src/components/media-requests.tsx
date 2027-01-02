import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Check,
	CircleHelp,
	Clapperboard,
	RefreshCw,
	Trash2,
	X,
} from "lucide-react";
import { useState } from "react";
import type { Provider, Reading } from "#/lib/adapters/providers";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { type ConnectionHealth, connectionHealth } from "./connection-health";
import { providersQueryRoot } from "./connections";
import { mediaRequestsQueryKey, mediaRequestsQueryRoot } from "./media-model";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

const path = "/api/actions";
const providersPath = "/api/providers";
const action = "overseerr_review_request";

export { mediaRequestsQueryKey, mediaRequestsQueryRoot };

type Decision = "approve" | "decline";
export type OverseerrRequestRow = {
	providerId: string;
	providerName: string;
	requestId: number;
	name: string;
	detail: string;
	/** Only the admin's own page is told these two. */
	requestedBy?: string;
	folder?: string;
	/** What Overseerr reported at the last check; missing when it did not. */
	manager?: string;
	profile?: string;
	freeSpace?: string;
	tmdbId: number | null;
	checkedAt: string;
	reviewsEnabled: boolean;
};
export type OverseerrConnection = {
	providerId: string;
	providerName: string;
	reviewsEnabled: boolean;
	lastCheck: "ok" | "failed" | "unchecked";
	checkedAt: string | null;
};
type Step = { name: string; status: string; createdAt: string };
export type OverseerrJob = {
	id: string;
	action: string;
	actor: string;
	target: string;
	status: string;
	planHash: string;
	expiresAt: string;
	canReject?: boolean;
	input: { providerId?: string; requestId?: number; decision?: Decision };
	result: { observed?: string; verifiedAt?: string } | null;
	steps: Step[];
};

/** What Overseerr reports about a request after its approval. */
type Progress = {
	failed: boolean;
	added?: { manager?: string; before?: true };
	downloads?: { count: number; percent?: number };
	library?: "some" | "all";
	checkedAt: string;
};

const destination = (row?: OverseerrRequestRow): [string, string][] =>
	[
		["Quality profile", row?.profile],
		["Manager", row?.manager],
		["Folder", row?.folder],
		["Storage", row?.freeSpace && `${row.freeSpace} available`],
	].filter((entry): entry is [string, string] => Boolean(entry[1]));

export interface MediaRequestsSnapshot {
	connections: OverseerrConnection[];
	requests: OverseerrRequestRow[];
	jobs: OverseerrJob[];
}

const actors: Record<string, string> = {
	ui: "you",
	"hub-ai": "Hub AI",
	mcp: "an agent key",
};

/** Jobs that provably never reached the provider: unclaimed, or closed before the apply step. */
export function neverSent(job: OverseerrJob): boolean {
	if (["pending", "stale", "expired"].includes(job.status)) return true;
	return (
		job.status === "failed" && !job.steps.some((step) => step.name === "apply")
	);
}

/** Resolve freshness from matching saved provider metadata when available. */
export function resolveConnectionHealth(
	connection: OverseerrConnection,
	providers: readonly Provider[] | undefined,
	now = Date.now(),
): { health: ConnectionHealth; detail?: string } {
	const matched = providers?.find(
		(provider) => provider.id === connection.providerId,
	);
	if (matched) {
		return {
			health: connectionHealth(matched, now),
			detail: matched.reading?.detail,
		};
	}
	if (connection.lastCheck === "unchecked" || !connection.checkedAt) {
		return {
			health: {
				state: "unchecked",
				label: "Not checked yet",
				action: "Check",
			},
		};
	}
	if (connection.lastCheck === "failed") {
		return {
			health: {
				state: "failed",
				label: "Last check failed",
				action: "Retry",
				checkedAt: connection.checkedAt,
			},
		};
	}
	return {
		health: connectionHealth(
			{
				reading: {
					ok: true,
					checkedAt: connection.checkedAt,
					detail: "",
					items: [],
				},
			},
			now,
		),
	};
}

/** Admin review of real Overseerr requests (screens 23–24 & desktop 45–46). Every write needs an exact, confirmed plan. */
export function MediaRequests({
	userId,
	providers,
	manageConnections,
	onUnauthorized,
	openDownloads,
	openMedia,
	now = Date.now(),
}: {
	userId?: string;
	providers?: Provider[];
	manageConnections?: () => void;
	onUnauthorized: () => void;
	openDownloads: () => void;
	openMedia?: () => void;
	now?: number;
}) {
	const queryClient = useQueryClient();
	const queryKey = mediaRequestsQueryKey(userId);
	const [plan, setPlan] = useState<OverseerrJob>();
	const [done, setDone] = useState<{
		job: OverseerrJob;
		name: string;
		row?: OverseerrRequestRow;
	}>();
	const [mutating, setMutating] = useState(false);
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();

	const query = useQuery<MediaRequestsSnapshot, unknown>({
		queryKey,
		enabled: online,
		retry: false,
		refetchOnWindowFocus: false,
		queryFn: async ({ signal }) => {
			try {
				const [list, catalog] = await Promise.all([
					sessionRequest<{
						result: {
							connections: OverseerrConnection[];
							requests: OverseerrRequestRow[];
						};
					}>(
						path,
						{
							action: "overseerr_list_requests",
							input: {},
						},
						signal,
					),
					sessionRequest<{ jobs: OverseerrJob[] }>(path, undefined, signal),
				]);
				return {
					connections: list.result.connections,
					requests: list.result.requests,
					jobs: catalog.jobs.filter((job) => job.action === action),
				};
			} catch (error) {
				if (error instanceof Response && error.status === 401) {
					queryClient.removeQueries({ queryKey: mediaRequestsQueryRoot });
					onUnauthorized();
				}
				throw error;
			}
		},
	});

	const rows = query.data?.requests;
	const connections = query.data?.connections ?? [];
	const jobs = query.data?.jobs ?? [];
	const busy = mutating || query.isFetching || !online;
	const offlineEmpty = !online && !query.data;

	async function refresh(): Promise<OverseerrJob[] | undefined> {
		if (!online) return undefined;
		setNotice("");
		const result = await query.refetch();
		return result.data?.jobs;
	}

	function fail(error: unknown, message: string) {
		if (error instanceof Response && error.status === 401) {
			queryClient.removeQueries({ queryKey: mediaRequestsQueryRoot });
			onUnauthorized();
		} else {
			setNotice(message);
		}
	}

	async function run<T>(work: () => Promise<T>, message: string) {
		setMutating(true);
		setNotice("");
		try {
			return await work();
		} catch (error) {
			fail(error, message);
		} finally {
			setMutating(false);
		}
	}

	async function toggle(providerId: string, enabled: boolean) {
		if (!online) return;
		await run(
			() => sessionRequest(path, { reviewAccess: { providerId, enabled } }),
			"Could not change request reviews.",
		);
		await query.refetch();
	}

	async function propose(row: OverseerrRequestRow, decision: Decision) {
		if (!online) return;
		const result = await run(
			() =>
				sessionRequest<{ job: OverseerrJob }>(path, {
					action,
					input: {
						providerId: row.providerId,
						requestId: row.requestId,
						decision,
					},
				}),
			"Could not prepare the review. Select Check in Connections and try again.",
		);
		if (result) {
			setPlan(result.job);
			await query.refetch();
		}
	}

	async function dismissProposal(job: OverseerrJob) {
		if (!online) return;
		const result = await run(
			() =>
				sessionRequest<{ job: OverseerrJob }>(path, {
					reject: job.id,
					planHash: job.planHash,
				}),
			"Could not dismiss this proposal. Refresh and check its current status.",
		);
		if (result) {
			if (plan?.id === job.id) setPlan(undefined);
			setNotice("Proposal dismissed. Nothing was sent to Overseerr.");
			await query.refetch();
		}
	}

	async function confirm(job: OverseerrJob) {
		if (!online) return;
		setMutating(true);
		setNotice("");
		let result: { job: OverseerrJob } | undefined;
		try {
			try {
				result = await sessionRequest<{ job: OverseerrJob }>(path, {
					approve: job.id,
					planHash: job.planHash,
				});
			} catch (error) {
				if (error instanceof Response && error.status === 401) {
					queryClient.removeQueries({ queryKey: mediaRequestsQueryRoot });
					onUnauthorized();
					return;
				}
			}
			setPlan(undefined);
			if (result)
				setDone({
					job: result.job,
					name: label(result.job),
					row: source(result.job),
				});
			// A lost or failed response proves nothing: read the job back before saying what happened.
			let refetched = await query.refetch();
			const settledJob =
				result?.job ??
				refetched.data?.jobs.find((entry) => entry.id === job.id);
			const providerId = settledJob?.input.providerId ?? job.input.providerId;
			const requestId = settledJob?.input.requestId ?? job.input.requestId;
			const writeSettled = Boolean(
				settledJob && settledJob.status !== "running" && !neverSent(settledJob),
			);
			const stillPending = Boolean(
				providerId &&
					requestId !== undefined &&
					refetched.data?.requests.some(
						(row) =>
							row.providerId === providerId && row.requestId === requestId,
					),
			);
			if (writeSettled && stillPending && providerId) {
				const providerName =
					connections.find((c) => c.providerId === providerId)?.providerName ??
					providers?.find((p) => p.id === providerId)?.name ??
					"Overseerr";
				let checkOk = false;
				try {
					const polled = await sessionRequest<{
						provider: Provider;
						reading: Reading;
					}>(providersPath, { action: "poll", id: providerId });
					if (polled.reading?.ok) {
						checkOk = true;
						const updatedProvider: Provider = {
							...polled.provider,
							reading: polled.reading,
						};
						queryClient.setQueriesData<{ providers?: Provider[] }>(
							{ queryKey: providersQueryRoot },
							(current) =>
								current?.providers
									? {
											...current,
											providers: current.providers.map((item) =>
												item.id === updatedProvider.id ? updatedProvider : item,
											),
										}
									: current,
						);
						await queryClient.invalidateQueries({
							queryKey: providersQueryRoot,
						});
						refetched = await query.refetch();
					}
				} catch (error) {
					if (error instanceof Response && error.status === 401) {
						queryClient.removeQueries({ queryKey: mediaRequestsQueryRoot });
						queryClient.removeQueries({ queryKey: providersQueryRoot });
						onUnauthorized();
						return;
					}
				}
				if (!checkOk && result) {
					setNotice(
						`Could not refresh ${providerName}; the list shown is from an older check.`,
					);
				}
			} else {
				void queryClient.invalidateQueries({ queryKey: providersQueryRoot });
			}
			const after = refetched.data?.jobs;
			if (!result) {
				const current = after?.find((entry) => entry.id === job.id);
				setNotice(
					current && neverSent(current)
						? "Ancharr did not send this change. The plan changed or expired, or Overseerr could not be rechecked. Review the request again."
						: "Outcome unknown. Open Overseerr and check this request before trying again. Ancharr will not retry.",
				);
			}
		} finally {
			setMutating(false);
		}
	}

	const source = (job: OverseerrJob) =>
		rows?.find(
			(row) =>
				row.providerId === job.input.providerId &&
				row.requestId === job.input.requestId,
		);
	const label = (job: OverseerrJob) =>
		source(job)?.name ?? `Request #${job.input.requestId}`;

	if (done) {
		return (
			<Outcome
				job={done.job}
				name={done.name}
				row={done.row}
				userId={userId}
				online={online}
				onUnauthorized={onUnauthorized}
				notice={notice}
				back={() => setDone(undefined)}
				openDownloads={openDownloads}
				openMedia={openMedia}
			/>
		);
	}

	if (plan) {
		const decision = plan.input.decision === "decline" ? "decline" : "approve";
		const matchedRow = source(plan);
		const matchedConnection = connections.find(
			(entry) => entry.providerId === plan.input.providerId,
		);
		const healthInfo = matchedConnection
			? resolveConnectionHealth(matchedConnection, providers, now)
			: undefined;
		return (
			<section
				className="media-review-grid"
				aria-live="polite"
				aria-label="Confirm request review"
			>
				<div className="space-y-3">
					<span className="hub-icon text-(--ancharr-warning)">
						<Clapperboard aria-hidden />
					</span>
					<h2 className="hub-heading">
						{decision === "approve" ? "Confirm approval" : "Confirm decline"}
					</h2>
					<p className="text-sm text-(--ancharr-secondary)">
						Ancharr rechecks the request live in Overseerr, sends this one
						change and reads it back. It never retries on its own.
					</p>
					{healthInfo?.health.state === "stale" && (
						<p className="text-sm text-(--ancharr-warning)">
							Saved reading is out of date. Ancharr will verify the live request
							state in Overseerr before sending.
						</p>
					)}
				</div>
				<div className="hub-card space-y-4">
					<dl className="divide-y text-sm">
						{[
							["Request", label(plan)],
							[
								"Connection",
								matchedConnection?.providerName ?? "Unknown connection",
							],
							["TMDB", String(matchedRow?.tmdbId ?? "Not reported")],
							...destination(matchedRow),
							["Decision", decision === "approve" ? "Approve" : "Decline"],
							["Proposed by", actors[plan.actor] ?? plan.actor],
							["Expires", new Date(plan.expiresAt).toLocaleTimeString()],
							["Plan", plan.planHash.slice(0, 12)],
						].map(([term, value]) => (
							<div key={term} className="flex justify-between gap-4 py-3">
								<dt className="hub-caption shrink-0">{term}</dt>
								<dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
							</div>
						))}
					</dl>
					{mutating && (
						<output className="hub-caption block">
							Rechecking and sending to Overseerr…
						</output>
					)}
					<OfflineReadOnlyNotice message="Media request approvals and declines are disabled while offline." />
					<Button
						className="h-11 w-full"
						disabled={busy}
						onClick={() => void confirm(plan)}
					>
						{decision === "approve" ? <Check aria-hidden /> : <X aria-hidden />}
						{decision === "approve" ? "Approve request" : "Decline request"}
					</Button>
					{plan.canReject && (
						<Button
							variant="secondary"
							className="h-11 w-full"
							disabled={busy}
							onClick={() => void dismissProposal(plan)}
						>
							<Trash2 aria-hidden />
							Dismiss proposal
						</Button>
					)}
					<Button
						variant="ghost"
						className="h-11 w-full"
						disabled={busy}
						onClick={() => setPlan(undefined)}
					>
						Decide later
					</Button>
				</div>
			</section>
		);
	}

	const proposals = jobs.filter((job) => job.status === "pending");
	const unknown = jobs.filter(
		(job) => job.status === "running" || job.status === "unverified",
	);

	return (
		<section className="space-y-4">
			<header className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 className="hub-heading">Media requests</h2>
					<p className="hub-caption">
						{offlineEmpty
							? "Offline · Request state unavailable"
							: query.isPending
								? "Loading…"
								: query.isError
									? "Request state unavailable"
									: connections.length === 0
										? "Overseerr is not connected"
										: `${rows?.length ?? 0} pending · Overseerr`}
					</p>
				</div>
				<div className="flex items-center gap-2">
					{manageConnections && (
						<Button
							variant="outline"
							className="min-h-11"
							onClick={manageConnections}
						>
							Connections
						</Button>
					)}
					<Button
						variant="ghost"
						className="min-h-11"
						disabled={busy}
						onClick={() => void refresh()}
					>
						<RefreshCw aria-hidden /> Refresh
					</Button>
				</div>
			</header>

			<OfflineReadOnlyNotice message="Media request approvals, declines, and review toggles are disabled while offline." />

			{query.isError && (
				<section className="hub-card space-y-2" role="alert">
					<h3 className="hub-heading">Overseerr requests unavailable</h3>
					<p className="hub-caption">
						Could not load Overseerr requests from Ancharr. Select Refresh, or
						sign in again.
					</p>
				</section>
			)}

			{notice && (
				<output className="hub-card block text-sm text-(--ancharr-warning)">
					{notice}
				</output>
			)}

			{offlineEmpty ? (
				<section className="hub-card">
					<p className="hub-caption">
						You are offline. Reconnect to load Overseerr requests.
					</p>
				</section>
			) : query.isPending ? (
				<section className="hub-card" aria-busy="true" aria-live="polite">
					<p className="hub-caption">Loading Overseerr requests…</p>
				</section>
			) : null}

			{mutating && (
				<output className="hub-caption block">
					Working… controls return when this finishes.
				</output>
			)}

			{unknown.map((job) => (
				<output
					key={job.id}
					className="hub-card block text-sm text-(--ancharr-warning)"
				>
					{label(job)}: outcome not confirmed. Open Overseerr to check it.
					Ancharr will not retry.
				</output>
			))}

			{proposals.map((job) => (
				<div
					key={job.id}
					className="hub-card flex flex-wrap items-center justify-between gap-3"
				>
					<span>
						<strong>{label(job)}</strong>
						<span className="hub-caption block">
							{actors[job.actor] ?? job.actor} proposed to {job.input.decision}{" "}
							· Expires {new Date(job.expiresAt).toLocaleTimeString()}
						</span>
					</span>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="secondary"
							className="min-h-11"
							disabled={busy}
							onClick={() => setPlan(job)}
						>
							Review plan
						</Button>
						{job.canReject && (
							<Button
								variant="ghost"
								className="min-h-11"
								disabled={busy}
								onClick={() => void dismissProposal(job)}
							>
								Dismiss
							</Button>
						)}
					</div>
				</div>
			))}

			{!query.isPending && !query.isError && connections.length === 0 && (
				<section className="hub-card space-y-3">
					<h3 className="hub-heading">No Overseerr connection</h3>
					<p className="hub-caption">
						Connect Overseerr in Connections and run Check to view and review
						pending media requests.
					</p>
					{manageConnections && (
						<Button
							variant="outline"
							className="h-11"
							onClick={manageConnections}
						>
							Open Connections
						</Button>
					)}
				</section>
			)}

			{connections.map((provider) => {
				const { health, detail } = resolveConnectionHealth(
					provider,
					providers,
					now,
				);
				return (
					<div
						key={provider.providerId}
						className="hub-card flex flex-wrap items-center justify-between gap-4"
					>
						<div className="min-w-0 space-y-1">
							<div className="flex flex-wrap items-center gap-2">
								<strong id={`reviews-${provider.providerId}`}>
									Allow request reviews · {provider.providerName}
								</strong>
								<span
									className={
										health.state === "ok" ? "hub-status" : "hub-status warn"
									}
									data-state={health.state}
								>
									{health.label}
								</span>
							</div>
							<span className="hub-caption block">
								Off by default. Turns off again if the address or API key
								changes.
								{health.state === "failed" && detail ? ` ${detail}` : ""}
							</span>
							{health.checkedAt && (
								<time
									className="block text-xs text-muted-foreground"
									dateTime={health.checkedAt}
								>
									Checked {new Date(health.checkedAt).toLocaleString()}
								</time>
							)}
						</div>
						<Switch
							aria-labelledby={`reviews-${provider.providerId}`}
							checked={provider.reviewsEnabled}
							disabled={busy}
							onCheckedChange={(enabled) =>
								void toggle(provider.providerId, enabled)
							}
						/>
					</div>
				);
			})}

			{!query.isPending &&
				!query.isError &&
				connections.length > 0 &&
				rows?.length === 0 && (
					<p className="hub-card hub-caption">
						{connections.some((entry) => entry.lastCheck === "ok")
							? "No pending requests in the last check. Select Check on the Overseerr connection to refresh."
							: "Pending requests are unknown until an Overseerr check succeeds."}
					</p>
				)}

			{rows?.map((row) => {
				const conn = connections.find(
					(entry) => entry.providerId === row.providerId,
				);
				const health = conn
					? resolveConnectionHealth(conn, providers, now).health
					: undefined;
				const stale = health?.state === "stale";
				return (
					<article
						key={`${row.providerId}:${row.requestId}`}
						className="hub-card space-y-4"
					>
						<div className="flex items-center justify-between gap-3 border-b pb-3">
							<div className="flex min-w-0 items-center gap-3">
								<span className="hub-icon text-(--ancharr-warning)">
									<Clapperboard aria-hidden />
								</span>
								<span className="min-w-0">
									<strong className="block wrap-anywhere">{row.name}</strong>
									<span className="hub-caption block wrap-anywhere">
										{row.detail}
									</span>
								</span>
							</div>
							{stale && <span className="hub-status warn">Out of date</span>}
						</div>
						<dl className="space-y-2 text-sm">
							{row.requestedBy && (
								<div className="flex justify-between gap-4">
									<dt className="hub-caption shrink-0">Requested by</dt>
									<dd className="min-w-0 wrap-anywhere">{row.requestedBy}</dd>
								</div>
							)}
							{destination(row).map(([term, value]) => (
								<div key={term} className="flex justify-between gap-4">
									<dt className="hub-caption shrink-0">{term}</dt>
									<dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
								</div>
							))}
							<div className="flex justify-between gap-4">
								<dt className="hub-caption">Source</dt>
								<dd>{row.providerName}</dd>
							</div>
							<div className="flex justify-between gap-4">
								<dt className="hub-caption">TMDB</dt>
								<dd>{row.tmdbId ?? "Not reported"}</dd>
							</div>
							<div className="flex justify-between gap-4">
								<dt className="hub-caption">Checked</dt>
								<dd>
									<time dateTime={row.checkedAt}>
										{new Date(row.checkedAt).toLocaleString()}
									</time>
								</dd>
							</div>
						</dl>
						<p className="text-sm text-(--ancharr-secondary)">
							After approval, Overseerr passes it to{" "}
							{row.manager ?? "Radarr or Sonarr"}. Follow the download in
							Downloads after the next Check.
						</p>
						{stale && (
							<p className="text-sm text-(--ancharr-warning)">
								This reading is out of date. Ancharr rechecks Overseerr live
								before confirming, or run Check in Connections first.
							</p>
						)}
						{row.reviewsEnabled && row.tmdbId === null ? (
							<p className="hub-caption">
								Overseerr did not report which title this is. Select Check on
								the connection before reviewing it.
							</p>
						) : row.reviewsEnabled ? (
							<div className="grid gap-2 @min-[560px]:grid-cols-2">
								<Button
									className="h-11"
									disabled={busy}
									onClick={() => void propose(row, "approve")}
								>
									<Check aria-hidden /> Approve request
								</Button>
								<Button
									variant="secondary"
									className="h-11"
									disabled={busy}
									onClick={() => void propose(row, "decline")}
								>
									<X aria-hidden /> Decline
								</Button>
							</div>
						) : (
							<p className="hub-caption">
								Turn on request reviews for this connection to approve or
								decline here.
							</p>
						)}
					</article>
				);
			})}
		</section>
	);
}

function Outcome({
	job,
	name,
	row,
	userId,
	online,
	onUnauthorized,
	notice,
	back,
	openDownloads,
	openMedia,
}: {
	job: OverseerrJob;
	name: string;
	row?: OverseerrRequestRow;
	userId?: string;
	online: boolean;
	onUnauthorized: () => void;
	notice?: string;
	back: () => void;
	openDownloads: () => void;
	openMedia?: () => void;
}) {
	const declined = job.input.decision === "decline";
	const verified = job.status === "succeeded";
	const follow = verified && !declined;
	const queryClient = useQueryClient();
	const progress = useQuery<Progress, unknown>({
		queryKey: [...mediaRequestsQueryKey(userId), "progress", job.id],
		enabled: follow && online,
		retry: false,
		refetchOnWindowFocus: false,
		// Overseerr adds the title a moment after the approval, so the first minute is watched.
		refetchInterval: ({ state }) =>
			(!state.data?.added || state.data.added.before) &&
			!state.data?.failed &&
			state.dataUpdateCount + state.errorUpdateCount < 6
				? 10_000
				: false,
		queryFn: async ({ signal }) => {
			try {
				const answer = await sessionRequest<{ progress: Progress }>(
					path,
					{ requestProgress: job.id },
					signal,
				);
				return answer.progress;
			} catch (error) {
				if (error instanceof Response && error.status === 401) {
					queryClient.removeQueries({ queryKey: mediaRequestsQueryRoot });
					onUnauthorized();
				}
				throw error;
			}
		},
	});
	const now = progress.data;
	const sent = job.steps.find(
		(step) => step.name === "apply" && step.status !== "running",
	)?.status;
	const title = verified
		? declined
			? "Request declined"
			: "Request approved"
		: job.status === "failed"
			? "Request not changed"
			: "Outcome not confirmed";
	const steps: [string, string, boolean | null][] = [
		["Confirmed by you", "Ancharr", true],
		[
			sent === "accepted"
				? "Sent to Overseerr"
				: sent === "rejected"
					? "Overseerr refused the change"
					: "No reply from Overseerr",
			"Not retried",
			sent === "accepted" ? true : sent === "rejected" ? false : null,
		],
		[
			verified
				? "Verified in Overseerr"
				: `Overseerr reports ${job.result?.observed ?? "unknown"}`,
			job.result?.verifiedAt
				? new Date(job.result.verifiedAt).toLocaleTimeString()
				: "Not read back",
			verified ? true : null,
		],
	];
	// Later stages appear only once Overseerr reports them.
	if (now?.failed)
		steps.push([
			"Not handed over",
			"Overseerr reports that Radarr or Sonarr did not take it",
			false,
		]);
	if (now?.added)
		steps.push([
			`${now.added.before ? "Already in" : "Added to"} ${now.added.manager ?? "Radarr or Sonarr"}`,
			now.added.before
				? "It was there before this approval"
				: "Reported by Overseerr",
			true,
		]);
	if (now?.downloads)
		steps.push([
			now.downloads.percent === undefined
				? "Downloading"
				: `Downloading · ${now.downloads.percent}%`,
			now.downloads.count === 1
				? "1 download reported by Overseerr"
				: `${now.downloads.count} downloads reported by Overseerr`,
			true,
		]);
	if (now?.library)
		steps.push([
			now.library === "all" ? "In the library" : "Partly in the library",
			"Reported by Overseerr",
			true,
		]);
	return (
		<section
			className="media-review-grid"
			aria-live="polite"
			aria-label={title}
		>
			<div className="space-y-3">
				<span
					className={
						verified
							? "hub-icon text-primary"
							: "hub-icon text-(--ancharr-warning)"
					}
				>
					{verified ? (
						<Check aria-hidden />
					) : job.status === "failed" ? (
						<X aria-hidden />
					) : (
						<CircleHelp aria-hidden />
					)}
				</span>
				<h2 className="hub-heading">{title}</h2>
				<p className="hub-caption">{name}</p>
				{follow && (row?.profile || row?.manager) && (
					<p className="hub-caption wrap-anywhere">
						{[row.profile, row.manager].filter(Boolean).join(" · ")}
					</p>
				)}
				{!verified && (
					<p className="text-sm text-(--ancharr-secondary)">
						Open Overseerr to confirm the request state before trying again.
						Ancharr will not retry automatically.
					</p>
				)}
				{notice && (
					<output className="block text-sm text-(--ancharr-warning)">
						{notice}
					</output>
				)}
			</div>
			<div className="hub-card space-y-4">
				<ol className="space-y-3">
					{steps.map(([stepLabel, detail, ok]) => (
						<li key={stepLabel} className="flex items-center gap-3">
							<span
								className={
									ok === false
										? "text-(--ancharr-warning)"
										: ok
											? "text-primary"
											: "text-(--ancharr-secondary)"
								}
							>
								{ok === false ? (
									<X aria-hidden />
								) : ok ? (
									<Check aria-hidden />
								) : (
									<CircleHelp aria-hidden />
								)}
							</span>
							<span>
								<strong className="block">{stepLabel}</strong>
								<span className="hub-caption">{detail}</span>
							</span>
						</li>
					))}
				</ol>
				{follow && (
					<div className="space-y-2">
						<output className="hub-caption block">
							{!online
								? "You are offline, so the next steps are not known."
								: progress.isError
									? "Could not read the next steps from Overseerr. The approval itself is verified."
									: !now
										? "Reading the next steps from Overseerr…"
										: now.library === "all"
											? `Read ${new Date(now.checkedAt).toLocaleTimeString()}`
											: `Read ${new Date(now.checkedAt).toLocaleTimeString()}. Later steps appear when Overseerr reports them.`}
						</output>
						<Button
							variant="outline"
							className="h-11 w-full"
							disabled={!online || progress.isFetching}
							onClick={() => void progress.refetch()}
						>
							<RefreshCw aria-hidden />
							{progress.isFetching ? "Checking…" : "Check again"}
						</Button>
					</div>
				)}
				<Button className="h-11 w-full" onClick={openDownloads}>
					View downloads
				</Button>
				<Button variant="ghost" className="h-11 w-full" onClick={back}>
					Back to requests
				</Button>
				{openMedia && (
					<Button variant="ghost" className="h-11 w-full" onClick={openMedia}>
						Back to media
					</Button>
				)}
			</div>
		</section>
	);
}
