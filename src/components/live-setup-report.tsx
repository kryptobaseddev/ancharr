import { Check, Undo2 } from "lucide-react";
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
import { focusIfLost } from "./dialog-focus";
import { Reported, type Send, systems } from "./live-setup-cards";
import { Assessment, Folded } from "./live-setup-findings";
import {
	canName,
	changeLabel,
	changeState,
	deviceKnowledge,
	evidence,
	foundAt,
	foundCounts,
	givenName,
	ITS_OWN_NAME,
	isSettled,
	keptPrivate,
	lastNames,
	limitNotes,
	lookNote,
	namesToConfirm,
	needsOwnSave,
	planOutcome,
	planTitle,
	plural,
	possibleServices,
	saysItIs,
	serviceName,
	suggestedName,
	toName,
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
		// What was confirmed may already have moved focus to its result.
		else if (asked.current) focusIfLost(trigger.current);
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
function undoQuestion(view: SetupRunView, change: SetupChange): string {
	const also = undoneTogether(view.changes, change).map(
		(other) => `“${changeLabel(other, view).name}”`,
	);
	const shown = also.slice(0, 5).join(", ");
	return also.length
		? `Setup recorded this in one step with ${plural(also.length, "other change")}, so undoing it also undoes ${shown}${also.length > 5 ? ` and ${also.length - 5} more` : ""}. Anything edited since is kept.`
		: "Undo this change? If it was edited since, it is kept.";
}

/** Result of an undo in words, including what it left alone. */
export function undoSummary(report: UndoReport): string {
	const { kept = [], needed = [] } = report;
	const changed = report.conflicts - needed.length;
	const list = (names: string[]) =>
		names.length ? `: ${names.map((name) => `“${name}”`).join(", ")}` : "";
	return [
		`${plural(report.undone, "change")} undone.`,
		changed
			? `${plural(changed, "change")} kept because something edited ${changed === 1 ? "it" : "them"} since${list(kept)}.`
			: "",
		needed.length
			? `${plural(needed.length, "change")} kept because something that stays belongs there${list(needed)}.`
			: "",
		report.manual
			? `${plural(report.manual, "change")} ${report.manual === 1 ? "needs" : "need"} your review in Knowledge.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
}

/** The products something may be, each with the button that says so. */
function PossibleServices({
	view,
	work,
	busy,
	save,
}: {
	view: SetupRunView;
	work: SetupWork;
	busy: boolean;
	save: (command: SetupCommand) => Promise<void>;
}): ReactElement | null {
	const id = useId();
	const possible = possibleServices(work);
	if (!possible.length) return null;
	const rules = evidence(work);
	const { place, through } = foundAt(work, view.work);
	const note = lookNote(view, work);
	// Only a service Ancharr can connect to is looked at again.
	const looks =
		through && possible.some((item) => drivers.some((d) => d === item.id));
	return (
		<div className="space-y-1.5 pb-1">
			<p className="text-sm wrap-anywhere">
				Possibly {possible.map(({ name }) => name).join(" or ")} at {place}. Its
				answers do not prove it.
				{rules.length > 0 && ` Seen: ${rules.join(", ")}.`}
			</p>
			{through && <p className="hub-caption">{through}</p>}
			{note && (
				<p className="text-sm text-(--ancharr-warning) wrap-anywhere">{note}</p>
			)}
			<div className="flex flex-wrap gap-2">
				{possible.map(({ id: service, name }) => (
					<Button
						key={service}
						type="button"
						variant="outline"
						className="min-h-11"
						aria-disabled={busy}
						aria-describedby={looks ? id : undefined}
						onClick={() =>
							void save({
								op: "confirm-service",
								runId: view.run.id,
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
				<p id={id} className="hub-caption wrap-anywhere">
					Ancharr then looks once at {place}, without a key, to make sure.
				</p>
			)}
		</div>
	);
}

/** The line above the list that says where the names filled in come from. */
const FROM_NETWORK = "setup-names-source";

/** One device setup could not identify: what it may be, and its name. */
function NameForm({
	view,
	group,
	typed,
	onType,
	send,
	onDone,
}: {
	view: SetupRunView;
	/** Everything unidentified that answers on this device. */
	group: SetupWork[];
	typed: string | undefined;
	onType: (name: string) => void;
	send: Send;
	onDone: () => void;
}): ReactElement {
	const id = useId();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [work] = group;
	const suggested = suggestedName(work);
	const name = typed ?? suggested?.name ?? "";
	// Behind a proxy the address, and what it says, are the proxy's.
	const says = work.detail.hostHeader ? null : saysItIs(work);
	const reported = [
		...new Set(group.flatMap((item) => serviceName(item).reported ?? [])),
	];
	const fromNetwork = suggested !== null && name === suggested.name;
	const itself = fromNetwork && suggested.from === "itself";
	const alone = needsOwnSave(work, name);
	const described = [
		fromNetwork && (itself ? `${id}-itself` : FROM_NETWORK),
		alone && `${id}-alone`,
		error && `${id}-error`,
	].filter(Boolean);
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
				if (name.trim())
					void save({
						op: "names",
						runId: view.run.id,
						names: [givenName(view, work, name.trim())],
					});
				else setError("Enter a name.");
			}}
		>
			{suggested?.from === "owner" && (
				<p className="font-medium wrap-anywhere">{suggested.name}</p>
			)}
			{group.map((item) => (
				<PossibleServices
					key={item.id}
					view={view}
					work={item}
					busy={busy}
					save={save}
				/>
			))}
			{canName(work) && (
				<>
					<Label htmlFor={id} className="block leading-snug wrap-anywhere">
						Name for{" "}
						{work.detail.serviceId ? foundAt(work, view.work).place : work.ip}
					</Label>
					{says && <p className="hub-caption wrap-anywhere">{says}</p>}
					{reported.map((text) => (
						<Reported key={text} text={text} />
					))}
					{itself && (
						<p id={`${id}-itself`} className="hub-caption">
							{ITS_OWN_NAME}
						</p>
					)}
					{alone && (
						<p id={`${id}-alone`} className="hub-caption">
							Too long for a name, so “Confirm all” leaves it out. Save it here
							if it is right.
						</p>
					)}
					<div className="flex gap-2">
						<Input
							id={id}
							name="name"
							value={name}
							onChange={(event) => onType(event.target.value)}
							maxLength={80}
							autoComplete="off"
							className="h-11"
							aria-invalid={Boolean(error)}
							aria-describedby={described.join(" ") || undefined}
						/>
						<Button type="submit" variant="outline" className="h-11">
							{busy ? "Saving…" : "Save"}
						</Button>
					</div>
				</>
			)}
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

/** Every device setup could not identify, with the name to confirm or give. */
export function Unidentified({
	view,
	send,
}: {
	view: SetupRunView;
	send: Send;
}): ReactElement | null {
	const heading = useRef<HTMLHeadingElement>(null);
	const [typed, setTyped] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const groups = toName(view);
	const names = namesToConfirm(view, typed);
	const last = lastNames(view);
	// The section stays after the last one is named, so focus has somewhere to land.
	const had = useRef(false);
	had.current ||= groups.length > 0 || last !== null;
	if (!had.current) return null;
	const done = () => heading.current?.focus();
	async function act(command: SetupCommand) {
		if (busy) return;
		setBusy(true);
		setError("");
		const failed = await send(command);
		setBusy(false);
		if (failed) setError(failed);
		else done();
	}
	const ready = groups.filter(([work]) => suggestedName(work));
	const rows = (part: SetupWork[][]) =>
		part.map((group) => (
			<li key={group[0].id}>
				<NameForm
					view={view}
					group={group}
					typed={typed[group[0].id]}
					onType={(name) =>
						setTyped((before) => ({ ...before, [group[0].id]: name }))
					}
					send={send}
					onDone={done}
				/>
			</li>
		));
	return (
		<section
			className="hub-card space-y-4"
			aria-labelledby="setup-unknown"
			aria-busy={busy}
		>
			<header>
				<h2
					id="setup-unknown"
					ref={heading}
					tabIndex={-1}
					className="hub-heading"
				>
					Name your devices
				</h2>
				<p className="hub-caption">
					{groups.length
						? `Setup recorded ${plural(groups.length, "device")} without knowing what ${groups.length === 1 ? "it is" : "they are"}. ${ready.length ? "Names that are known are filled in: check them, then confirm. " : ""}This is optional.`
						: "Everything has a name now."}
				</p>
			</header>
			{names.length > 1 && (
				<Button
					type="button"
					className="min-h-11"
					aria-disabled={busy}
					onClick={() => void act({ op: "names", runId: view.run.id, names })}
				>
					<Check aria-hidden />
					{busy ? "Saving…" : `Confirm all ${names.length} names`}
				</Button>
			)}
			{last && (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
					<span>{plural(last.count, "name")} confirmed</span>
					<Button
						type="button"
						variant="ghost"
						className="min-h-11"
						aria-disabled={busy}
						onClick={() =>
							void act({
								op: "undo-names",
								runId: view.run.id,
								batch: last.batch,
							})
						}
					>
						<Undo2 aria-hidden />
						Undo names
					</Button>
				</div>
			)}
			{error && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{error}
				</p>
			)}
			{ready.some(([work]) => suggestedName(work)?.from !== "itself") && (
				<p id={FROM_NETWORK} className="hub-caption">
					From your network or the device itself, not confirmed yet
				</p>
			)}
			{groups.length > 0 && (
				<Folded
					className="space-y-4"
					// Those without a name to offer wait behind the ones that only need a yes.
					shown={Math.min(ready.length || 4, 10)}
					more="more to name"
					items={rows(groups)}
				/>
			)}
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
	const { services } = foundCounts(view);
	const { identified, partly, unknown, groups } = deviceKnowledge(view);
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
				<div>
					<dt>Identified</dt>
					<dd>{plural(identified, "device")}</dd>
				</div>
				<div>
					<dt>Partly identified</dt>
					<dd>{plural(partly, "device")}</dd>
				</div>
				<div>
					<dt>Unknown</dt>
					<dd>{plural(unknown, "device")}</dd>
				</div>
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
			{groups.length > 0 && (
				<div className="space-y-2">
					<h3 className="font-semibold">What helps with the unknown ones</h3>
					<ul className="space-y-2 text-sm">
						{groups.map(({ count, what, step }) => (
							<li key={what}>
								<strong className="block font-medium">
									{plural(count, "device")} {what}
								</strong>
								{step}
							</li>
						))}
					</ul>
				</div>
			)}
			{limits.map((note) => (
				<p key={note} className="text-sm text-(--ancharr-warning)">
					{note}
				</p>
			))}
			<output className="block text-sm">{notice}</output>
			{changes.length > 0 ? (
				<>
					<details open={changes.length <= 5}>
						<summary className="-my-2.5 min-h-11 cursor-pointer py-2.5 font-semibold">
							What setup recorded in Ancharr ({changes.length})
						</summary>
						<ul className="auth-list">
							{changes.map((change) => {
								const { kind, name, address, quoted } = changeLabel(
									change,
									view,
								);
								return (
									<li key={change.id} className="auth-list-row">
										<span>
											<strong>{quoted ? <q>{name}</q> : name}</strong>
											<small>
												{kind}
												{address && ` · ${address}`} · {changeState(change)}
											</small>
										</span>
										{change.status === "applied" && canUndo && (
											<Confirmed
												label="Undo"
												name={`Undo ${kind.toLowerCase()} ${name}${address ? ` at ${address}` : ""}`}
												icon={<Undo2 aria-hidden />}
												variant="ghost"
												question={undoQuestion(view, change)}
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
					<Folded
						className="list-disc space-y-1 pl-5 text-sm"
						shown={3}
						items={hidden.map((item) => (
							<Assessment key={item.id} item={item} view={view} />
						))}
					/>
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
