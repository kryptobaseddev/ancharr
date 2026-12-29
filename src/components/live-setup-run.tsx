import { Pause, Play, Square, Undo2 } from "lucide-react";
import {
	type FormEvent,
	type ReactElement,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { useOnlineStatus } from "#/lib/offline-status";
import { focusIfLost } from "./dialog-focus";
import { ExternalPlan, NeedsYou, type Send } from "./live-setup-cards";
import { Activity, Conclusions, SetupMap } from "./live-setup-findings";
import {
	interruptedUndo,
	isOver,
	isSettled,
	moreBudget,
	phaseLabels,
	runStatus,
	stalledSince,
	whatWaits,
} from "./live-setup-model";
import { Confirmed, Report, Unidentified } from "./live-setup-report";
import { StepBar } from "./onboarding-parts";
import {
	type SetupCommand,
	type SetupRunView,
	setupPhases,
} from "./setup-agent-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

function Steer({ runId, send }: { runId: string; send: Send }): ReactElement {
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = event.currentTarget;
		const text = String(new FormData(form).get("text") ?? "").trim();
		if (!text) return;
		setBusy(true);
		const failed = await send({ op: "steer", runId, text });
		setBusy(false);
		setNotice({
			ok: !failed,
			text: failed ?? "Sent. The model reads it before its next step.",
		});
		if (!failed) form.reset();
	}
	return (
		<form
			className="space-y-1.5"
			aria-busy={busy}
			onSubmit={(event) => void submit(event)}
		>
			<Label htmlFor="setup-steer">Tell the AI model something</Label>
			<div className="flex gap-2">
				<Input
					id="setup-steer"
					name="text"
					required
					maxLength={1000}
					autoComplete="off"
					className="h-11"
					placeholder="The NAS in the garage is only for backups"
					aria-describedby="setup-steer-hint"
				/>
				<Button type="submit" variant="outline" className="h-11">
					{busy ? "Sending…" : "Send"}
				</Button>
			</div>
			<p id="setup-steer-hint" className="hub-caption">
				Do not write passwords or keys here. This text goes to the model.
			</p>
			{notice && (
				<p
					role={notice.ok ? "status" : "alert"}
					className={notice.ok ? "text-sm" : "text-sm text-(--ancharr-warning)"}
				>
					{notice.text}
				</p>
			)}
		</form>
	);
}

function RunControls({
	view,
	send,
	control,
}: {
	view: SetupRunView;
	send: Send;
	/** For commands that replace the button that was pressed. */
	control: Send;
}): ReactElement | null {
	const [busy, setBusy] = useState(false);
	const online = useOnlineStatus();
	// A busy button is not disabled for real: that would drop the focus it has.
	const writesDisabled = busy || !online;
	const { run } = view;
	if (isOver(run)) return null;
	const act = async (command: SetupCommand) => {
		if (writesDisabled) return;
		setBusy(true);
		await control(command);
		setBusy(false);
	};
	const more = run.pauseReason === "budget" ? moreBudget(run) : null;
	return (
		<div className="space-y-3">
			{run.status === "paused" && run.pauseReason === "budget" && (
				<p className="text-sm">
					{more
						? `Continuing allows ${more.summary}.`
						: "This run is at the largest size allowed. Stop it, then run setup again; what it recorded stays."}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				{run.status === "running" && (
					<Button
						type="button"
						variant="outline"
						className="min-h-11"
						disabled={!online}
						aria-disabled={writesDisabled}
						onClick={() => void act({ op: "pause", runId: run.id })}
					>
						<Pause aria-hidden />
						Pause
					</Button>
				)}
				{run.status === "paused" && run.pauseReason === "ips" && (
					<Button
						type="button"
						className="min-h-11"
						disabled={!online}
						aria-disabled={writesDisabled}
						onClick={() =>
							void act({ op: "resume", runId: run.id, pace: "slow" })
						}
					>
						<Play aria-hidden />
						Continue in slow mode
					</Button>
				)}
				{run.status === "paused" &&
					(run.pauseReason === "budget" ? (
						more && (
							<Button
								type="button"
								className="min-h-11"
								disabled={!online}
								aria-disabled={writesDisabled}
								onClick={() =>
									void act({
										op: "budget",
										runId: run.id,
										budget: more.budget,
									})
								}
							>
								<Play aria-hidden />
								Allow more and continue
							</Button>
						)
					) : (
						<Button
							type="button"
							variant={run.pauseReason === "ips" ? "outline" : "default"}
							className="h-auto min-h-11 max-w-full whitespace-normal"
							disabled={!online}
							aria-disabled={writesDisabled}
							onClick={() =>
								void act({
									op: "resume",
									runId: run.id,
									...(run.pauseReason === "range" && { approveRanges: true }),
								})
							}
						>
							<Play aria-hidden />
							{run.pauseReason === "ips"
								? "Resume at the same pace"
								: run.pauseReason === "range"
									? `Approve ${run.scope.ranges.join(", ")} and resume`
									: run.pauseReason === "starter"
										? "Take over and resume"
										: "Resume"}
						</Button>
					))}
				{run.status === "paused" && run.pauseReason === "knowledge" && (
					<Button asChild variant="outline" className="min-h-11">
						<a href="#knowledge">Open Knowledge</a>
					</Button>
				)}
				<Confirmed
					label="Stop"
					icon={<Square aria-hidden />}
					question="Stop this run? You cannot resume it. What it recorded stays until you undo it."
					confirm="Stop setup"
					onConfirm={() => act({ op: "cancel", runId: run.id })}
				/>
			</div>
			{run.model && <Steer runId={run.id} send={send} />}
		</div>
	);
}

/** An undo that stopped halfway, with the one action that finishes it. */
function InterruptedUndo({
	view,
	undo,
	onDone,
}: {
	view: SetupRunView;
	undo: (changeId?: string) => Promise<string>;
	/** Takes the focus a finished undo leaves behind, as it removes the button. */
	onDone: () => void;
}): ReactElement {
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const open = interruptedUndo(view);
	const pressed = useRef(false);
	const over = !open;
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the button going away counts
	useEffect(() => {
		if (over && pressed.current) onDone();
		pressed.current = false;
	}, [over]);
	return (
		<>
			{open && (
				<div role="alert" className="setup-card space-y-2">
					<p className="text-sm font-medium text-(--ancharr-warning)">
						{open.text}
					</p>
					<Button
						type="button"
						className="h-auto min-h-11 max-w-full whitespace-normal wrap-anywhere"
						aria-disabled={busy}
						onClick={async () => {
							if (busy) return;
							setBusy(true);
							pressed.current = true;
							// Without an id this would undo the whole run, which the owner did not ask for.
							setNotice(await undo(open.changeId));
							setBusy(false);
						}}
					>
						<Undo2 aria-hidden />
						{busy
							? "Undoing…"
							: open.changeId
								? `Finish undoing ${open.name ? `“${open.name}”` : "this change"}`
								: "Undo"}
					</Button>
				</div>
			)}
			{/* On the page before it has words, so a screen reader announces them. */}
			<output className="block text-sm empty:sr-only">{notice}</output>
		</>
	);
}

/** Says when a run has stopped getting anywhere, instead of letting it look busy. */
function StallNotice({ view }: { view: SetupRunView }): ReactElement | null {
	const { run } = view;
	const seen = useRef({ at: run.progressAt, since: Date.now() });
	if (seen.current.at !== run.progressAt)
		seen.current = { at: run.progressAt, since: Date.now() };
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(timer);
	}, []);
	const since = stalledSince(run, now, now - seen.current.since);
	if (!since) return null;
	return (
		<output className="setup-card block space-y-1">
			<span className="block font-medium text-(--ancharr-warning)">
				No progress since{" "}
				{new Date(since).toLocaleTimeString([], {
					hour: "2-digit",
					minute: "2-digit",
				})}
			</span>
			<span className="block text-sm">
				Setup may be waiting on a slow device. You can keep waiting, or pause or
				stop it below. What it found is saved.
			</span>
		</output>
	);
}

/** The run on screen, in every state from running to undone. */
export function RunScreen({
	view,
	lostAt,
	hubError = false,
	error,
	notice,
	send,
	undo,
	onRetry,
	actions,
}: {
	view: SetupRunView;
	/** When the hub last answered; set only while its state cannot be read. */
	lostAt?: number;
	/** The hub answers, but with an error: the network is fine and the hub is not. */
	hubError?: boolean;
	error?: string;
	/** What the hub is still finishing; nothing went wrong. */
	notice?: string;
	send: Send;
	undo: (changeId?: string) => Promise<string>;
	onRetry: () => void;
	/** What to do once the run is over. */
	actions: ReactNode;
}): ReactElement {
	const heading = useRef<HTMLHeadingElement>(null);
	const { run, progress } = view;
	const status = runStatus(view);
	const over = isOver(run);
	const waiting = whatWaits(view) !== null;
	const controlled = useRef(false);
	/** Pause, resume and stop replace their own button, so focus follows to the new headline. */
	const control: Send = async (command) => {
		controlled.current = true;
		const failed = await send(command);
		if (failed) controlled.current = false;
		return failed;
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: only another state moves focus
	useEffect(() => {
		if (!controlled.current) return;
		controlled.current = false;
		heading.current?.focus();
	}, [run.status, run.pauseReason]);
	// A new run moves focus here from the Start button that was just removed.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a different run moves focus
	useEffect(() => {
		heading.current?.focus();
	}, [run.id]);
	return (
		<>
			<section className="hub-card space-y-4" aria-labelledby="setup-status">
				<header className="space-y-1">
					<p className="auth-eyebrow">Setup</p>
					<h1
						id="setup-status"
						ref={heading}
						tabIndex={-1}
						className="hub-title"
					>
						{status.title}
					</h1>
					<p className="text-sm">{status.detail}</p>
					<p className="hub-caption wrap-anywhere">
						{over ? "Scanned" : "Scanning only"} {run.scope.ranges.join(", ")}
						{run.pace === "slow" && " · Slow pace"}
						{!run.model && " · Working without an AI model"}
					</p>
				</header>
				{/* Only the headline is announced; counts change too often to read aloud. */}
				<output className="sr-only">
					{status.title}. {status.detail}
				</output>
				{!over && (
					<>
						<StepBar
							steps={setupPhases.map((phase) => [phase, phaseLabels[phase]])}
							current={run.phase}
						/>
						{run.phase === "sweep" && progress && progress.hostsTotal > 0 && (
							<div className="space-y-1">
								<progress
									className="hub-progress"
									max={progress.hostsTotal}
									value={progress.hostsDone}
									aria-label="Addresses checked"
								/>
								<p className="hub-caption">
									{progress.hostsDone} of {progress.hostsTotal} addresses
									checked
								</p>
							</div>
						)}
					</>
				)}
				{lostAt !== undefined && (
					<div role="alert" className="setup-card space-y-2">
						<p className="text-sm">
							{hubError
								? "The hub answers, but reports an error reading setup."
								: "The hub cannot be reached."}{" "}
							This is what it reported at{" "}
							{new Date(lostAt).toLocaleTimeString()}. Setup runs on the hub, so
							closing this page does not stop it.
						</p>
						<Button
							type="button"
							variant="outline"
							className="min-h-11"
							onClick={onRetry}
						>
							Try again now
						</Button>
					</div>
				)}
				{error && (
					<p role="alert" className="text-sm text-(--ancharr-warning)">
						{error}
					</p>
				)}
				<output className="block text-sm empty:hidden">{notice}</output>
				<InterruptedUndo
					view={view}
					undo={undo}
					onDone={() => focusIfLost(heading.current)}
				/>
				<StallNotice key={run.id} view={view} />
				<RunControls view={view} send={send} control={control} />
				{(run.status === "cancelled" || run.status === "failed") && (
					<p className="text-sm">
						This run has stopped, so it takes no more answers or keys. Run setup
						again to continue; what it recorded stays.
					</p>
				)}
				{isSettled(run) && actions}
				{!over && (
					<p className="hub-caption">
						You can leave this page. Setup continues on the hub and this screen
						picks up where it is.
					</p>
				)}
			</section>
			<div className="setup-columns">
				<div className="setup-column">
					{(waiting || !over) && <NeedsYou view={view} send={send} />}
					<ExternalPlan key={run.id} view={view} send={send} />
					{over && !["undoing", "undone"].includes(run.status) && (
						<Unidentified view={view} send={send} />
					)}
					{over && <Report view={view} undo={undo} />}
				</div>
				<div className="setup-column">
					<SetupMap view={view} />
					<Conclusions view={view} />
					<Activity view={view} />
				</div>
			</div>
		</>
	);
}
