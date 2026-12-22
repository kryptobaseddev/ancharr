import { Check, CircleHelp, Clapperboard, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { sessionRequest } from "#/lib/owner-request";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

const path = "/api/actions";
const action = "overseerr_review_request";

type Decision = "approve" | "decline";
type Row = {
	providerId: string;
	providerName: string;
	requestId: number;
	name: string;
	detail: string;
	tmdbId: number | null;
	checkedAt: string;
	reviewsEnabled: boolean;
};
type Connection = {
	providerId: string;
	providerName: string;
	reviewsEnabled: boolean;
	lastCheck: "ok" | "failed" | "unchecked";
	checkedAt: string | null;
};
type Step = { name: string; status: string; createdAt: string };
type Job = {
	id: string;
	action: string;
	actor: string;
	target: string;
	status: string;
	planHash: string;
	expiresAt: string;
	input: { providerId?: string; requestId?: number; decision?: Decision };
	result: { observed?: string; verifiedAt?: string } | null;
	steps: Step[];
};

const actors: Record<string, string> = {
	ui: "you",
	"hub-ai": "Hub AI",
	mcp: "an agent key",
};

/** Jobs that provably never reached the provider: unclaimed, or closed before the apply step. */
function neverSent(job: Job): boolean {
	if (["pending", "stale", "expired"].includes(job.status)) return true;
	return (
		job.status === "failed" && !job.steps.some((step) => step.name === "apply")
	);
}

/** Admin review of real Overseerr requests. Every write needs an exact, confirmed plan. */
export function MediaRequests({
	onUnauthorized,
	openDownloads,
}: {
	onUnauthorized: () => void;
	openDownloads: () => void;
}) {
	const [rows, setRows] = useState<Row[]>();
	const [connections, setConnections] = useState<Connection[]>([]);
	const [jobs, setJobs] = useState<Job[]>([]);
	const [plan, setPlan] = useState<Job>();
	const [done, setDone] = useState<Job>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");

	const fail = useCallback(
		(error: unknown, message: string) => {
			if (error instanceof Response && error.status === 401) onUnauthorized();
			else setNotice(message);
		},
		[onUnauthorized],
	);
	const refresh = useCallback(async () => {
		try {
			const [list, catalog] = await Promise.all([
				sessionRequest<{
					result: { connections: Connection[]; requests: Row[] };
				}>(path, {
					action: "overseerr_list_requests",
					input: {},
				}),
				sessionRequest<{ jobs: Job[] }>(path),
			]);
			setRows(list.result.requests);
			setConnections(list.result.connections);
			const own = catalog.jobs.filter((job) => job.action === action);
			setJobs(own);
			return own;
		} catch (error) {
			fail(
				error,
				"Could not load Overseerr requests from Ancharr. Select Refresh, or sign in again.",
			);
		}
	}, [fail]);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function run<T>(work: () => Promise<T>, message: string) {
		setBusy(true);
		setNotice("");
		try {
			return await work();
		} catch (error) {
			fail(error, message);
		} finally {
			setBusy(false);
		}
	}

	async function toggle(providerId: string, enabled: boolean) {
		await run(
			() => sessionRequest(path, { reviewAccess: { providerId, enabled } }),
			"Could not change request reviews.",
		);
		await refresh();
	}

	async function propose(row: Row, decision: Decision) {
		const result = await run(
			() =>
				sessionRequest<{ job: Job }>(path, {
					action,
					input: {
						providerId: row.providerId,
						requestId: row.requestId,
						decision,
					},
				}),
			"Could not prepare the review. Select Check in Connections and try again.",
		);
		if (result) setPlan(result.job);
	}

	async function confirm(job: Job) {
		setBusy(true);
		setNotice("");
		let result: { job: Job } | undefined;
		try {
			result = await sessionRequest<{ job: Job }>(path, {
				approve: job.id,
				planHash: job.planHash,
			});
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				setBusy(false);
				onUnauthorized();
				return;
			}
		}
		setPlan(undefined);
		if (result) setDone(result.job);
		// A lost or failed response proves nothing: read the job back before saying what happened.
		const after = await refresh();
		if (!result) {
			const current = after?.find((entry) => entry.id === job.id);
			setNotice(
				current && neverSent(current)
					? "Ancharr did not send this change. The plan changed or expired, or Overseerr could not be rechecked. Review the request again."
					: "Outcome unknown. Open Overseerr and check this request before trying again. Ancharr will not retry.",
			);
		}
		setBusy(false);
	}

	const source = (job: Job) =>
		rows?.find(
			(row) =>
				row.providerId === job.input.providerId &&
				row.requestId === job.input.requestId,
		);
	const label = (job: Job) =>
		rows?.find(
			(row) =>
				row.providerId === job.input.providerId &&
				row.requestId === job.input.requestId,
		)?.name ?? `Request #${job.input.requestId}`;

	if (done)
		return (
			<Outcome
				job={done}
				name={label(done)}
				back={() => setDone(undefined)}
				openDownloads={openDownloads}
			/>
		);

	if (plan) {
		const decision = plan.input.decision === "decline" ? "decline" : "approve";
		return (
			<section className="hub-card max-w-xl space-y-4" aria-live="polite">
				<h2 className="hub-heading">
					{decision === "approve" ? "Confirm approval" : "Confirm decline"}
				</h2>
				<p className="text-sm text-(--ancharr-secondary)">
					Ancharr rechecks the request in Overseerr, sends this one change and
					reads it back. It never retries on its own.
				</p>
				<dl className="divide-y">
					{[
						["Request", label(plan)],
						[
							"Connection",
							connections.find(
								(entry) => entry.providerId === plan.input.providerId,
							)?.providerName ?? "Unknown connection",
						],
						["TMDB", String(source(plan)?.tmdbId ?? "Not reported")],
						["Decision", decision === "approve" ? "Approve" : "Decline"],
						["Proposed by", actors[plan.actor] ?? plan.actor],
						["Expires", new Date(plan.expiresAt).toLocaleTimeString()],
						["Plan", plan.planHash.slice(0, 12)],
					].map(([term, value]) => (
						<div key={term} className="flex justify-between gap-4 py-3">
							<dt className="hub-caption">{term}</dt>
							<dd className="text-right">{value}</dd>
						</div>
					))}
				</dl>
				{busy && (
					<output className="block hub-caption">
						Rechecking and sending to Overseerr…
					</output>
				)}
				<Button
					className="h-11 w-full"
					disabled={busy}
					onClick={() => confirm(plan)}
				>
					{decision === "approve" ? <Check aria-hidden /> : <X aria-hidden />}
					{decision === "approve" ? "Approve request" : "Decline request"}
				</Button>
				<Button
					variant="ghost"
					className="h-11 w-full"
					disabled={busy}
					onClick={() => setPlan(undefined)}
				>
					Decide later
				</Button>
			</section>
		);
	}

	const providers = connections;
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
						{rows ? `${rows.length} pending` : "Loading"}　·　Overseerr
					</p>
				</div>
				<Button
					variant="ghost"
					className="min-h-11"
					disabled={busy}
					onClick={() => void refresh()}
				>
					<RefreshCw aria-hidden /> Refresh
				</Button>
			</header>
			{notice && (
				<output className="hub-card block text-sm text-(--ancharr-warning)">
					{notice}
				</output>
			)}
			{busy && (
				<output className="block hub-caption">
					Working… controls return when this finishes.
				</output>
			)}
			{unknown.map((job) => (
				<output key={job.id} className="hub-card block text-sm">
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
							{actors[job.actor] ?? job.actor} proposed to {job.input.decision}
						</span>
					</span>
					<Button
						variant="secondary"
						className="min-h-11"
						disabled={busy}
						onClick={() => setPlan(job)}
					>
						Review plan
					</Button>
				</div>
			))}
			{providers.map((provider) => (
				<div
					key={provider.providerId}
					className="hub-card flex items-center justify-between gap-4"
				>
					<span>
						<strong id={`reviews-${provider.providerId}`}>
							Allow request reviews · {provider.providerName}
						</strong>
						<span className="hub-caption block">
							Off by default. Turns off again if the address or API key changes.
							{provider.lastCheck === "failed"
								? " Last check failed."
								: provider.lastCheck === "unchecked"
									? " Not checked yet."
									: ""}
						</span>
					</span>
					<Switch
						aria-labelledby={`reviews-${provider.providerId}`}
						checked={provider.reviewsEnabled}
						disabled={busy}
						onCheckedChange={(enabled) =>
							void toggle(provider.providerId, enabled)
						}
					/>
				</div>
			))}
			{rows?.length === 0 && (
				<p className="hub-card hub-caption">
					No pending requests in the last check. Select Check on the Overseerr
					connection to refresh.
				</p>
			)}
			{rows?.map((row) => (
				<article
					key={`${row.providerId}:${row.requestId}`}
					className="hub-card space-y-4"
				>
					<div className="flex items-center gap-3 border-b pb-3">
						<span className="hub-icon text-(--ancharr-warning)">
							<Clapperboard aria-hidden />
						</span>
						<span className="min-w-0">
							<strong className="block">{row.name}</strong>
							<span className="hub-caption">{row.detail}</span>
						</span>
					</div>
					<dl className="space-y-2 text-sm">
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
						After approval, Overseerr passes it to Radarr or Sonarr. Follow the
						download in Downloads after the next Check.
					</p>
					{row.reviewsEnabled && row.tmdbId === null ? (
						<p className="hub-caption">
							Overseerr did not report which title this is. Select Check on the
							connection before reviewing it.
						</p>
					) : row.reviewsEnabled ? (
						<div className="grid gap-2 sm:grid-cols-2">
							<Button
								className="h-11"
								disabled={busy}
								onClick={() => propose(row, "approve")}
							>
								<Check aria-hidden /> Approve request
							</Button>
							<Button
								variant="secondary"
								className="h-11"
								disabled={busy}
								onClick={() => propose(row, "decline")}
							>
								Decline
							</Button>
						</div>
					) : (
						<p className="hub-caption">
							Turn on request reviews for this connection to approve or decline
							here.
						</p>
					)}
				</article>
			))}
		</section>
	);
}

function Outcome({
	job,
	name,
	back,
	openDownloads,
}: {
	job: Job;
	name: string;
	back: () => void;
	openDownloads: () => void;
}) {
	const declined = job.input.decision === "decline";
	const verified = job.status === "succeeded";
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
	if (verified && !declined)
		steps.push([
			"Radarr or Sonarr handoff",
			"Handled by Overseerr; shown in Downloads after a Check",
			null,
		]);
	return (
		<section className="hub-card max-w-xl space-y-4" aria-live="polite">
			<div>
				<h2 className="hub-heading">{title}</h2>
				<p className="hub-caption">{name}</p>
			</div>
			<ol className="space-y-3">
				{steps.map(([label, detail, ok]) => (
					<li key={label} className="flex items-center gap-3">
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
							<strong className="block">{label}</strong>
							<span className="hub-caption">{detail}</span>
						</span>
					</li>
				))}
			</ol>
			{!verified && (
				<p className="text-sm">
					Open Overseerr to confirm the request's state before trying again.
				</p>
			)}
			<Button className="h-11 w-full" onClick={openDownloads}>
				View downloads
			</Button>
			<Button variant="ghost" className="h-11 w-full" onClick={back}>
				Back
			</Button>
		</section>
	);
}
