import { useEffect, useState } from "react";
import { sessionRequest } from "#/lib/owner-request";
import type {
	Checkup,
	CheckupSummary,
	CoverageState,
} from "#/lib/routines/checkup";
import { relativeTime } from "./briefing";
import { checkupHash, connectionHash, revealOnce } from "./hub-navigation";
import type { useRoutines } from "./routines";
import { Button } from "./ui/button";

const stateLabels: Record<CoverageState, string> = {
	current: "Current",
	partial: "Partly covered",
	stale: "Out of date",
	unavailable: "Unavailable",
	"not-covered": "Not covered",
};

const dated = (iso: string) =>
	new Date(iso).toLocaleString(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	});

const loadCheckup = async (id: string, signal: AbortSignal) =>
	(
		await sessionRequest<{ checkup: Checkup }>(
			`/api/routines?checkup=${encodeURIComponent(id)}`,
			undefined,
			signal,
		)
	).checkup;

/** A source, linked to its connection when it is one. */
function Source({ name, providerId }: { name: string; providerId?: string }) {
	return providerId ? (
		<a className="hub-link" href={`#${connectionHash(providerId)}`}>
			{name}
		</a>
	) : (
		name
	);
}

export function CheckupReport({ checkup }: { checkup: Checkup }) {
	return (
		<div className="basis-full space-y-4">
			<div>
				<h3 className="font-medium">Findings</h3>
				{checkup.findings.length ? (
					<ul className="divide-y divide-(--border)">
						{checkup.findings.map((finding) => (
							<li key={finding.fingerprint} className="space-y-1 py-3">
								<p className="font-medium wrap-anywhere">{finding.title}</p>
								<p className="hub-caption wrap-anywhere">{finding.detail}</p>
								<p className="hub-caption">
									Severity: {finding.severity} · Confidence:{" "}
									{finding.confidence}
								</p>
								<ul className="hub-caption" aria-label="Evidence">
									{finding.evidence.map((entry) => (
										<li key={`${entry.name}|${entry.checkedAt}`}>
											<Source {...entry} /> · {entry.freshness} ·{" "}
											{entry.checkedAt
												? dated(entry.checkedAt)
												: "no time known"}
										</li>
									))}
								</ul>
								{finding.unknowns.length > 0 && (
									<p className="hub-caption">
										Not known: {finding.unknowns.join(" ")}
									</p>
								)}
								<p className="text-sm">
									Suggested next step, for you to review: {finding.remediation}
								</p>
							</li>
						))}
					</ul>
				) : (
					<p className="hub-caption">
						No findings in the sources that were covered.
					</p>
				)}
				{checkup.omittedFindings > 0 && (
					<p className="hub-caption">
						{checkup.omittedFindings} more findings are counted but not listed.
					</p>
				)}
			</div>
			<div>
				<h3 className="font-medium">What was covered</h3>
				<ul className="divide-y divide-(--border)">
					{checkup.coverage.map((source) => (
						<li
							key={`${source.area}|${source.providerId ?? source.name}`}
							className="py-2"
						>
							<p>
								<Source {...source} /> · {stateLabels[source.state]}
							</p>
							<p className="hub-caption wrap-anywhere">
								{source.detail}{" "}
								{source.checkedAt
									? `Evidence from ${dated(source.checkedAt)}.`
									: "No evidence."}
							</p>
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}

function OpenCheckup({ id }: { id: string }) {
	const [state, setState] = useState<Checkup | "loading" | "failed">("loading");
	useEffect(() => {
		const controller = new AbortController();
		setState("loading");
		loadCheckup(id, controller.signal).then(setState, () => {
			if (!controller.signal.aborted) setState("failed");
		});
		return () => controller.abort();
	}, [id]);
	if (state === "loading")
		return (
			<p className="hub-caption basis-full" aria-live="polite">
				Loading checkup…
			</p>
		);
	if (state === "failed")
		return (
			<p role="alert" className="basis-full text-sm text-(--ancharr-warning)">
				This checkup could not load. Reload the page to try again.
			</p>
		);
	return <CheckupReport checkup={state} />;
}

function CheckupList({
	checkups,
	linked,
}: {
	checkups: readonly CheckupSummary[];
	linked?: string;
}) {
	const [open, setOpen] = useState(linked);
	/** Brings the checkup a link asked for into view, once. */
	const [reveal] = useState(revealOnce);
	const isOlder =
		linked !== undefined && !checkups.some(({ id }) => id === linked);
	return (
		<>
			{isOlder && (
				<div ref={reveal} tabIndex={-1} className="routine-row">
					<p className="min-w-0 flex-1 font-medium">An older checkup</p>
					<Button
						variant="outline"
						className="h-11"
						aria-expanded={open === linked}
						aria-label={`${open === linked ? "Close" : "Open"} the older checkup`}
						onClick={() => setOpen(open === linked ? undefined : linked)}
					>
						{open === linked ? "Close" : "Open"}
					</Button>
					{open === linked && <OpenCheckup id={linked} />}
				</div>
			)}
			<ul className="divide-y divide-(--border)">
				{checkups.map(({ id, startedAt, headline }) => (
					<li
						key={id}
						ref={id === linked ? reveal : undefined}
						tabIndex={id === linked ? -1 : undefined}
						className="routine-row"
					>
						<div className="min-w-0 flex-1">
							<p className="font-medium">
								<time dateTime={startedAt}>{dated(startedAt)}</time>
							</p>
							<p className="hub-caption">
								{headline} · {relativeTime(startedAt)}
							</p>
						</div>
						<Button
							variant="outline"
							className="h-11"
							aria-expanded={open === id}
							aria-label={`${open === id ? "Close" : "Open"} the checkup of ${dated(startedAt)}`}
							onClick={() => setOpen(open === id ? undefined : id)}
						>
							{open === id ? "Close" : "Open"}
						</Button>
						{open === id && <OpenCheckup id={id} />}
					</li>
				))}
			</ul>
			{checkups.length >= 20 && (
				<p className="hub-caption">
					These are the newest 20. Hub AI can open older ones.
				</p>
			)}
		</>
	);
}

/** Dated whole-home checkups. A link from Hub AI opens the one it names. */
export function Checkups({
	model,
	manage,
}: {
	model: ReturnType<typeof useRoutines>;
	manage: boolean;
}) {
	const checkups = model.data?.checkups ?? [];
	const hash = typeof window === "undefined" ? "" : window.location.hash;
	const linked = hash.startsWith(`#${checkupHash("")}`)
		? decodeId(hash.slice(checkupHash("").length + 1))
		: undefined;
	return (
		<section className="hub-card space-y-3" aria-labelledby="checkups">
			<h2 id="checkups" className="hub-heading">
				Whole-home checkups
			</h2>
			<p className="hub-caption">
				A checkup runs the local checks over what Ancharr has already saved and
				keeps the result under its date, with what it could not cover. It
				contacts no device and changes nothing on your network.
			</p>
			{manage && (
				<Button
					className="h-11 aria-disabled:opacity-50"
					// Not `disabled`, which would drop the keyboard focus. While busy, `send` does nothing.
					aria-disabled={model.busy}
					aria-busy={model.busy || undefined}
					onClick={() =>
						model.send(
							{ action: "checkup" },
							"Checkup finished. Open it below to read the result.",
						)
					}
				>
					{model.busy ? "Working…" : "Run a checkup"}
				</Button>
			)}
			{checkups.length || linked ? (
				<CheckupList key={linked} checkups={checkups} linked={linked} />
			) : (
				<p className="hub-caption">No checkup has run yet.</p>
			)}
		</section>
	);
}

function decodeId(value: string): string | undefined {
	try {
		return decodeURIComponent(value) || undefined;
	} catch {
		return undefined;
	}
}
