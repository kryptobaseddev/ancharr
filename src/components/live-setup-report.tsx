import { Undo2 } from "lucide-react";
import {
	type FormEvent,
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { drivers } from "#/lib/adapters/providers";
import { Reported, type Send, systems } from "./live-setup-cards";
import { Assessment } from "./live-setup-findings";
import {
	changeLabel,
	changeState,
	evidence,
	foundAt,
	foundCounts,
	isSettled,
	isUnidentified,
	keptPrivate,
	limitNotes,
	lookNote,
	planOutcome,
	planTitle,
	plural,
	possibleServices,
	serviceName,
	undoneTogether,
} from "./live-setup-model";
import type {
	SetupChange,
	SetupCommand,
	SetupRunSummary,
	SetupRunView,
	SetupWork,
	UndoReport,
} from "./setup-agent-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** A destructive action that asks once, in place, before it runs. */
export function Confirmed({
	label,
	name,
	variant = "outline",
	icon,
	question,
	confirm,
	onConfirm,
}: {
	label: string;
	/** The full name when the label alone does not say what it acts on. */
	name?: string;
	variant?: "outline" | "ghost";
	icon: ReactNode;
	question: string;
	confirm: string;
	onConfirm: () => Promise<unknown>;
}): ReactElement {
	const [asking, setAsking] = useState(false);
	const [busy, setBusy] = useState(false);
	const cancel = useRef<HTMLButtonElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const asked = useRef(false);
	useEffect(() => {
		if (asking) cancel.current?.focus();
		else if (asked.current) trigger.current?.focus();
		asked.current = asking;
	}, [asking]);
	if (!asking)
		return (
			<Button
				ref={trigger}
				type="button"
				variant={variant}
				className="min-h-11"
				aria-label={name}
				onClick={() => setAsking(true)}
			>
				{icon}
				{label}
			</Button>
		);
	return (
		<fieldset className="setup-card w-full space-y-3">
			<legend className="sr-only">{name ?? label}</legend>
			<p className="text-sm">{question}</p>
			<div className="flex flex-wrap gap-2">
				<Button
					type="button"
					variant="destructive"
					className="min-h-11"
					aria-disabled={busy}
					onClick={async () => {
						if (busy) return;
						setBusy(true);
						await onConfirm();
						setBusy(false);
						setAsking(false);
					}}
				>
					{busy ? "Working…" : confirm}
				</Button>
				<Button
					ref={cancel}
					type="button"
					variant="ghost"
					className="min-h-11"
					onClick={() => setAsking(false)}
				>
					Go back
				</Button>
			</div>
		</fieldset>
	);
}

/** What undoing one change does, named before the owner confirms. */
function undoQuestion(
	changes: readonly SetupChange[],
	change: SetupChange,
): string {
	const also = undoneTogether(changes, change).map(
		(other) => `“${changeLabel(other).name}”`,
	);
	const shown = also.slice(0, 5).join(", ");
	return also.length
		? `Setup recorded this in one step with ${plural(also.length, "other change")}, so undoing it also undoes ${shown}${also.length > 5 ? ` and ${also.length - 5} more` : ""}. Anything edited since is kept.`
		: "Undo this change? If it was edited since, it is kept.";
}

/** Result of an undo in words, including what it left alone. */
export function undoSummary(report: UndoReport): string {
	return [
		`${plural(report.undone, "change")} undone.`,
		report.conflicts
			? `${plural(report.conflicts, "change")} kept because something edited ${report.conflicts === 1 ? "it" : "them"} since${report.kept?.length ? `: ${report.kept.map((name) => `“${name}”`).join(", ")}` : ""}.`
			: "",
		report.manual
			? `${plural(report.manual, "change")} ${report.manual === 1 ? "needs" : "need"} your review in Knowledge.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
}

function NameForm({
	view,
	work,
	send,
	onDone,
}: {
	view: SetupRunView;
	work: SetupWork;
	send: Send;
	onDone: () => void;
}): ReactElement {
	const id = useId();
	const runId = view.run.id;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const { reported } = serviceName(work);
	const rules = evidence(work);
	const possible = possibleServices(work);
	const { place, through } = foundAt(work, view.work);
	const note = lookNote(view, work);
	// Only a service Ancharr can connect to is looked at again.
	const looks =
		through && possible.some((item) => drivers.some((d) => d === item.id));
	async function save(command: SetupCommand) {
		if (busy) return;
		setBusy(true);
		setError("");
		const failed = await send(command);
		setBusy(false);
		if (failed) setError(failed);
		else onDone();
	}
	return (
		<form
			className="space-y-1.5"
			aria-busy={busy}
			noValidate
			onSubmit={(event: FormEvent<HTMLFormElement>) => {
				event.preventDefault();
				const name = String(
					new FormData(event.currentTarget).get("name") ?? "",
				).trim();
				if (name) void save({ op: "name", runId, workId: work.id, name });
				else setError("Enter a name.");
			}}
		>
			{possible.length > 0 && (
				<div className="space-y-1.5 pb-1">
					<p className="text-sm wrap-anywhere">
						Possibly {possible.map(({ name }) => name).join(" or ")} at {place}.
						Its answers do not prove it.
						{rules.length > 0 && ` Seen: ${rules.join(", ")}.`}
					</p>
					{through && <p className="hub-caption">{through}</p>}
					{note && (
						<p className="text-sm text-(--ancharr-warning) wrap-anywhere">
							{note}
						</p>
					)}
					<div className="flex flex-wrap gap-2">
						{possible.map(({ id: service, name }) => (
							<Button
								key={service}
								type="button"
								variant="outline"
								className="min-h-11"
								aria-disabled={busy}
								aria-describedby={looks ? `${id}-look` : undefined}
								onClick={() =>
									void save({
										op: "confirm-service",
										runId,
										workId: work.id,
										service,
									})
								}
							>
								Yes, it is {name}
							</Button>
						))}
					</div>
					{looks && (
						<p id={`${id}-look`} className="hub-caption wrap-anywhere">
							Ancharr then looks once at {place}, without a key, to make sure.
						</p>
					)}
				</div>
			)}
			<Label htmlFor={id} className="block leading-snug wrap-anywhere">
				Name for {place}
			</Label>
			{through && !possible.length && <p className="hub-caption">{through}</p>}
			{reported && <Reported text={reported} />}
			<div className="flex gap-2">
				<Input
					id={id}
					name="name"
					maxLength={80}
					autoComplete="off"
					className="h-11"
					aria-invalid={Boolean(error)}
					aria-describedby={error ? `${id}-error` : undefined}
				/>
				<Button type="submit" variant="outline" className="h-11">
					{busy ? "Saving…" : "Save"}
				</Button>
			</div>
			{error && (
				<p
					id={`${id}-error`}
					role="alert"
					className="text-sm text-(--ancharr-warning)"
				>
					{error}
				</p>
			)}
		</form>
	);
}

/** Everything recorded without knowing what it is, together, each with a way to name it. */
export function Unidentified({
	view,
	send,
}: {
	view: SetupRunView;
	send: Send;
}): ReactElement | null {
	const heading = useRef<HTMLHeadingElement>(null);
	const items = view.work.filter(isUnidentified);
	// The section stays after the last one is named, so focus has somewhere to land.
	const had = useRef(false);
	had.current ||= items.length > 0;
	if (!had.current) return null;
	return (
		<section className="hub-card space-y-4" aria-labelledby="setup-unknown">
			<header>
				<h2
					id="setup-unknown"
					ref={heading}
					tabIndex={-1}
					className="hub-heading"
				>
					Not identified
				</h2>
				<p className="hub-caption">
					{items.length
						? `${plural(items.length, "service")} answered, but setup could not tell what ${items.length === 1 ? "it is" : "they are"}. Naming is optional; Ancharr has recorded ${items.length === 1 ? "it" : "them"} either way.`
						: "Everything has a name now."}
				</p>
			</header>
			{items.map((work) => (
				<NameForm
					key={work.id}
					view={view}
					work={work}
					send={send}
					onDone={() => heading.current?.focus()}
				/>
			))}
		</section>
	);
}

/** The final report: totals, every recorded change, and undo for one or all of them. */
export function Report({
	view,
	undo,
}: {
	view: SetupRunView;
	undo: (changeId?: string) => Promise<string>;
}): ReactElement {
	const heading = useRef<HTMLHeadingElement>(null);
	const [busy, setBusy] = useState("");
	const [notice, setNotice] = useState("");
	const { changes, work } = view;
	const applied = changes.filter((change) => change.status === "applied");
	const canUndo = isSettled(view.run);
	const limits = limitNotes(view);
	const outside = view.plans.filter((item) =>
		["applying", "applied", "unverified"].includes(item.status),
	);
	const hidden = keptPrivate(view);
	const connected = work.filter((item) => item.detail.connected === true);
	const { services, unknown } = foundCounts(view);
	async function run(changeId?: string) {
		if (busy) return;
		setBusy(changeId ?? "all");
		setNotice("");
		setNotice(await undo(changeId));
		setBusy("");
		heading.current?.focus();
	}
	return (
		<section
			className="hub-card space-y-4"
			aria-labelledby="setup-report"
			aria-busy={Boolean(busy)}
		>
			<h2 id="setup-report" ref={heading} tabIndex={-1} className="hub-heading">
				Report
			</h2>
			<dl className="device-vitals">
				<div>
					<dt>Found</dt>
					<dd>{plural(services, "service")}</dd>
				</div>
				{unknown > 0 && (
					<div>
						<dt>Not identified</dt>
						<dd>{plural(unknown, "device")}</dd>
					</div>
				)}
				<div>
					<dt>Connected</dt>
					<dd>{connected.length}</dd>
				</div>
				<div>
					<dt>Recorded</dt>
					<dd>{plural(applied.length, "change")}</dd>
				</div>
				<div>
					<dt>AI model</dt>
					<dd>{view.run.usage.tokens > 0 ? "Took part" : "Not used"}</dd>
				</div>
			</dl>
			{limits.map((note) => (
				<p key={note} className="text-sm text-(--ancharr-warning)">
					{note}
				</p>
			))}
			<output className="block text-sm">{notice}</output>
			{changes.length > 0 ? (
				<>
					<details open={changes.length <= 12}>
						<summary className="-my-2.5 cursor-pointer py-2.5 font-semibold">
							What setup recorded in Ancharr ({changes.length})
						</summary>
						<ul className="auth-list">
							{changes.map((change) => {
								const { kind, name, quoted } = changeLabel(change);
								return (
									<li key={change.id} className="auth-list-row">
										<span>
											<strong>{quoted ? <q>{name}</q> : name}</strong>
											<small>
												{kind} · {changeState(change)}
											</small>
										</span>
										{change.status === "applied" && canUndo && (
											<Confirmed
												label="Undo"
												name={`Undo ${kind.toLowerCase()} ${name}`}
												icon={<Undo2 aria-hidden />}
												variant="ghost"
												question={undoQuestion(changes, change)}
												confirm="Undo"
												onConfirm={() => run(change.id)}
											/>
										)}
									</li>
								);
							})}
						</ul>
					</details>
					{applied.length > 0 && canUndo && (
						<Confirmed
							label="Undo everything"
							icon={<Undo2 aria-hidden />}
							question={`Undo ${plural(applied.length, "change")} setup made in Ancharr? Anything edited since is kept.`}
							confirm="Undo everything"
							onConfirm={() => run()}
						/>
					)}
					<p className="hub-caption">
						Undo does not reverse approved changes to other systems, keys you
						entered, or checks and routines that already ran.
					</p>
				</>
			) : (
				<p className="text-sm">
					Setup recorded nothing in Ancharr, so there is nothing to undo here.
				</p>
			)}
			{outside.length > 0 && (
				<div className="space-y-1">
					<h3 className="font-semibold">Changed in other systems</h3>
					<p className="hub-caption">
						You approved these. They cannot be undone from here; change them in
						the system itself.
					</p>
					<ul className="list-disc space-y-1 pl-5 text-sm">
						{outside.map((item) => (
							<li key={item.id} className="wrap-anywhere">
								{planTitle(item, work)} · {systems[item.system]}
								{item.status !== "applied" && ` · ${planOutcome(item).label}`}
							</li>
						))}
					</ul>
				</div>
			)}
			{hidden.length > 0 && (
				<div className="space-y-1">
					<h3 className="font-semibold">Kept private on purpose</h3>
					<p className="hub-caption">
						Setup proposes no name or proxy for these. They stay reachable at
						their own address.
					</p>
					<ul className="list-disc space-y-1 pl-5 text-sm">
						{hidden.map((item) => (
							<Assessment key={item.id} item={item} />
						))}
					</ul>
				</div>
			)}
		</section>
	);
}

const results: Record<string, string> = {
	running: "Running",
	paused: "Paused",
	cancelled: "Stopped",
	completed: "Complete",
	failed: "Could not finish",
	undoing: "Being undone",
	undone: "Undone",
};

/** Every other setup, so its report and its undo stay within reach. */
export function EarlierSetups({
	runs,
	onOpen,
}: {
	runs: readonly SetupRunSummary[];
	onOpen: (runId: string) => void;
}): ReactElement | null {
	if (!runs.length) return null;
	return (
		<section className="hub-card" aria-labelledby="setup-earlier">
			<h2 id="setup-earlier" className="hub-heading">
				Other setups
			</h2>
			<ul className="auth-list mt-2">
				{runs.map((run) => {
					const date = new Date(run.createdAt).toLocaleString([], {
						dateStyle: "medium",
						timeStyle: "short",
					});
					return (
						<li key={run.id} className="auth-list-row">
							<span>
								<strong>{date}</strong>
								<small>
									{results[run.status] ?? "Unknown result"} ·{" "}
									{run.ranges.join(", ")}
								</small>
							</span>
							<Button
								type="button"
								variant="outline"
								className="min-h-11"
								aria-label={`Open the report of ${date}`}
								onClick={() => onOpen(run.id)}
							>
								Open report
							</Button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
