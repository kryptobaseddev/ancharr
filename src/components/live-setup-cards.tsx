import { KeyRound, MessageCircleQuestion, TriangleAlert } from "lucide-react";
import {
	type FormEvent,
	type ReactElement,
	useId,
	useRef,
	useState,
} from "react";
import { driverLabels } from "#/lib/adapters/providers";
import { pairingPreflight, signInLabels } from "./connection-health";
import {
	alsoFits,
	heldForOwner,
	isOver,
	itemChoices,
	keyRequest,
	onlyOwnPick,
	openQuestions,
	otherPicks,
	type PlanField,
	type PlanSideText,
	planGate,
	planOutcome,
	planTitle,
	planWaits,
	planWords,
	plural,
	questionText,
	throughChoice,
	whatWaits,
} from "./live-setup-model";
import {
	type PlanChoice,
	type PlanOption,
	planPick,
	type SetupCommand,
	type SetupPlanItem,
	type SetupQuestion,
	type SetupRunView,
} from "./setup-agent-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SecretInput } from "./ui/secret-input";
import { Textarea } from "./ui/textarea";

/** Resolves to an error to show, or null when the hub accepted the command. */
export type Send = (command: SetupCommand) => Promise<string | null>;

/** Text a device sent. Always quoted, labelled and rendered as plain text. */
export function Reported({
	text,
	source = "the device",
}: {
	text: string;
	source?: string;
}): ReactElement {
	return (
		<span className="block text-sm text-(--ancharr-secondary)">
			Reported by {source}: <q className="wrap-anywhere">{text}</q>
		</span>
	);
}

function CardError({ id, error }: { id: string; error: string }) {
	if (!error) return null;
	return (
		<p id={id} role="alert" className="text-sm text-(--ancharr-warning)">
			{error}
		</p>
	);
}

/** One question: each choice is a button, and optional text goes along with it. */
export function QuestionCard({
	runId,
	question,
	send,
	onDone,
}: {
	runId: string;
	question: SetupQuestion;
	send: Send;
	onDone: () => void;
}): ReactElement {
	const id = useId();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const { text, fromModel } = questionText(question);
	const purpose = question.allowText && question.textPurpose?.trim();

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const submitter = (event.nativeEvent as SubmitEvent).submitter;
		const choice =
			submitter instanceof HTMLButtonElement && submitter.value
				? submitter.value
				: null;
		const note = String(
			new FormData(event.currentTarget).get("text") ?? "",
		).trim();
		if (!choice && !note) {
			setError("Choose an answer or write one.");
			return;
		}
		setBusy(true);
		setError("");
		const failed = await send({
			op: "answer",
			runId,
			questionId: question.id,
			choice,
			text: note || null,
		});
		setBusy(false);
		if (failed) setError(failed);
		else onDone();
	}

	return (
		<form
			className="setup-card space-y-3"
			aria-labelledby={`${id}-prompt`}
			aria-busy={busy}
			onSubmit={(event) => void submit(event)}
		>
			<div className="flex items-start gap-3">
				<MessageCircleQuestion
					aria-hidden
					className="mt-0.5 size-5 shrink-0 text-primary"
				/>
				<div className="min-w-0 space-y-1">
					{fromModel && <p className="hub-caption">Asked by your AI model</p>}
					<p id={`${id}-prompt`} className="font-medium wrap-anywhere">
						{text}
					</p>
					{question.reported && (
						<Reported
							text={question.reported.text}
							source={question.reported.source}
						/>
					)}
				</div>
			</div>
			{purpose && (
				<div className="space-y-1.5">
					<Label htmlFor={`${id}-text`}>{purpose}</Label>
					<Textarea
						id={`${id}-text`}
						name="text"
						maxLength={1000}
						rows={2}
						aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
					/>
					<p id={`${id}-hint`} className="hub-caption">
						Do not type passwords or keys here. Setup asks for those on a
						separate key card.
					</p>
				</div>
			)}
			<CardError id={`${id}-error`} error={error} />
			<div className="flex flex-wrap gap-2">
				{question.choices.map((choice) => (
					<Button
						key={choice.id}
						type="submit"
						variant="outline"
						value={choice.id}
						className="h-auto min-h-11 max-w-full whitespace-normal wrap-anywhere"
						aria-disabled={busy}
					>
						{choice.label}
					</Button>
				))}
				{purpose && (
					<Button
						type="submit"
						variant="ghost"
						className="min-h-11"
						aria-disabled={busy}
					>
						Send only my text
					</Button>
				)}
			</div>
			{busy && <output className="block text-sm">Sending your answer…</output>}
		</form>
	);
}

/**
 * Secure key entry for one known service at one exact address. It never shows the question's
 * prompt or reported text: either could carry words from the model or a device. The inputs
 * are uncontrolled and emptied before the request leaves, and the value goes only to the hub.
 */
export function CredentialCard({
	runId,
	question,
	send,
	onDone,
}: {
	runId: string;
	question: SetupQuestion;
	send: Send;
	onDone: () => void;
}): ReactElement {
	const id = useId();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	/** Whether the error is about what was entered, not about skipping. */
	const [invalid, setInvalid] = useState(false);
	const target = keyRequest(question);
	const name = target ? driverLabels[target.driver] : "";
	const [identity, password] = (target && signInLabels[target.driver]) ?? [];
	const emailIdentity = identity === "Email";
	const optional = target?.driver === "traefik";
	const secret =
		password ?? (target?.driver === "pihole" ? "Password" : "API key or token");
	const clearText = target?.origin.startsWith("http:");
	const moved = Boolean(target?.previousOrigin || target?.previousTlsKeySha256);

	async function run(command: SetupCommand, failure: string) {
		setBusy(true);
		setError("");
		setInvalid(false);
		const failed = await send(command);
		setBusy(false);
		if (failed) {
			setError(`${failed}${failure}`);
			setInvalid(command.op === "credential");
		} else onDone();
	}

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || !target) return;
		const form = event.currentTarget;
		const data = new FormData(form);
		// Empty the inputs before anything else, so the key does not linger on the page.
		form.reset();
		const user = String(data.get("identity") ?? "").trim();
		const token = String(data.get("token") ?? "");
		if (optional && Boolean(user) !== Boolean(token)) {
			setError("Enter both username and password, or leave both blank.");
			setInvalid(true);
			return;
		}
		void run(
			{
				op: "credential",
				runId,
				questionId: question.id,
				...(user && { identity: user }),
				...(token && { token }),
			},
			" Enter it again to retry.",
		);
	}

	const skip = (
		<Button
			type="button"
			variant="ghost"
			className="min-h-11"
			aria-disabled={busy}
			onClick={() => {
				if (!busy)
					void run(
						{
							op: "answer",
							runId,
							questionId: question.id,
							choice: "skip",
							text: null,
						},
						"",
					);
			}}
		>
			Skip this service
		</Button>
	);

	if (!target)
		return (
			<section className="setup-card space-y-3" aria-label="Key request">
				<p>
					This key request does not name a known service and address, so it
					cannot take a key.
				</p>
				<CardError id={`${id}-error`} error={error} />
				{skip}
			</section>
		);

	return (
		<form
			className="setup-card space-y-3"
			autoComplete="off"
			aria-labelledby={`${id}-title`}
			aria-busy={busy}
			onSubmit={submit}
		>
			<div className="flex items-start gap-3">
				<KeyRound aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
				<div className="min-w-0 space-y-1">
					<h3 id={`${id}-title`} className="font-medium">
						Connect {name}
					</h3>
					<p className="text-sm" id={`${id}-target`}>
						This key will only ever be sent to{" "}
						<strong className="wrap-anywhere">{target.origin}</strong>
					</p>
					{target.tlsKeySha256 && (
						<p className="hub-caption wrap-anywhere">
							Tied to this security key too: {target.tlsKeySha256}
						</p>
					)}
				</div>
			</div>
			{target.sameProductAt.length > 0 && (
				<div className="setup-card flex items-start gap-3 border-(--ancharr-warning)">
					<TriangleAlert
						aria-hidden
						className="mt-0.5 size-5 shrink-0 text-(--ancharr-warning)"
					/>
					<p className="min-w-0 text-sm">
						<strong className="block font-medium text-(--ancharr-warning) wrap-anywhere">
							Another {name} was found at {target.sameProductAt.join(", ")}.
						</strong>
						One of them may not be yours. Enter this key only if you know{" "}
						{target.origin}.
					</p>
				</div>
			)}
			{moved && (
				<div className="setup-card space-y-1 text-sm">
					<p className="font-medium text-(--ancharr-warning)">
						This is no longer the device the earlier key was entered for.
					</p>
					<p>
						Continue only if you moved or replaced it. Otherwise skip this
						service.
					</p>
					<dl>
						<div>
							<dt className="hub-caption">Before</dt>
							<dd className="wrap-anywhere">
								{target.previousOrigin ?? target.origin}
								{target.previousTlsKeySha256 &&
									` · security key ${target.previousTlsKeySha256}`}
							</dd>
						</div>
						<div>
							<dt className="hub-caption">Now</dt>
							<dd className="wrap-anywhere">
								{target.origin}
								{target.tlsKeySha256 &&
									` · security key ${target.tlsKeySha256}`}
							</dd>
						</div>
					</dl>
				</div>
			)}
			{clearText && (
				<p className="text-sm text-(--ancharr-warning)">
					This address does not use HTTPS. The key travels unencrypted on your
					local network.
				</p>
			)}
			{pairingPreflight[target.driver] && (
				<ul className="hub-caption list-disc space-y-1 pl-5">
					{pairingPreflight[target.driver]?.map((line) => (
						<li key={line}>{line}</li>
					))}
				</ul>
			)}
			{identity && (
				<div className="space-y-1.5">
					<Label htmlFor={`${id}-identity`}>
						{identity}
						{optional ? " (optional)" : ""}
					</Label>
					<Input
						id={`${id}-identity`}
						name="identity"
						type={emailIdentity ? "email" : "text"}
						autoComplete="off"
						required={!optional}
						maxLength={256}
						className="h-11"
						aria-invalid={invalid}
						aria-describedby={invalid ? `${id}-error` : undefined}
					/>
				</div>
			)}
			<div className="space-y-1.5">
				<Label htmlFor={`${id}-token`}>
					{optional ? `${secret} (optional)` : secret}
				</Label>
				<SecretInput
					id={`${id}-token`}
					name="token"
					required={!optional}
					maxLength={4096}
					aria-invalid={invalid}
					aria-describedby={`${invalid ? `${id}-error ` : ""}${id}-target ${id}-storage`}
				/>
				<p id={`${id}-storage`} className="hub-caption">
					{optional
						? "Leave both fields blank if your private Traefik API does not use Basic Auth. Encrypted on the hub when provided; your AI model never sees it."
						: "Encrypted on the hub. Your AI model never sees it. Use a read-only account when the service offers one."}
				</p>
			</div>
			<CardError id={`${id}-error`} error={error} />
			<div className="flex flex-wrap gap-2">
				<Button type="submit" className="min-h-11" aria-disabled={busy}>
					{busy ? "Saving…" : `Connect ${name}`}
				</Button>
				{skip}
			</div>
		</form>
	);
}

/** Everything waiting for the owner. Focus returns to the heading once a card is answered. */
export function NeedsYou({
	view,
	send,
}: {
	view: SetupRunView;
	send: Send;
}): ReactElement {
	const heading = useRef<HTMLHeadingElement>(null);
	const open = openQuestions(view);
	const waits = whatWaits(view);
	const done = () => heading.current?.focus();
	return (
		<section className="hub-card space-y-4" aria-labelledby="setup-needs-you">
			<header>
				<h2
					id="setup-needs-you"
					ref={heading}
					tabIndex={-1}
					className="hub-heading"
				>
					Needs you
				</h2>
				<p className="hub-caption">
					{waits
						? `${waits}${isOver(view.run) ? "" : " Everything else continues while you decide."}`
						: "Nothing right now. Questions, key requests and plans appear here."}
				</p>
			</header>
			{heldForOwner(view) > 0 && (
				<Button asChild variant="outline" className="min-h-11">
					<a href="#ai">Waiting in Hub AI</a>
				</Button>
			)}
			{planWaits(view) && (
				<Button
					type="button"
					variant={open.length ? "outline" : "default"}
					className="min-h-11"
					onClick={() => document.getElementById("setup-plan")?.focus()}
				>
					Go to the plan
				</Button>
			)}
			{open.map((question) =>
				question.kind === "credential" ? (
					<CredentialCard
						key={question.id}
						runId={view.run.id}
						question={question}
						send={send}
						onDone={done}
					/>
				) : (
					<QuestionCard
						key={question.id}
						runId={view.run.id}
						question={question}
						send={send}
						onDone={done}
					/>
				),
			)}
		</section>
	);
}

export const systems: Record<SetupPlanItem["system"], string> = {
	dns: "DNS",
	proxy: "Reverse proxy",
	tailscale: "Tailscale",
};

function PlanFields({ fields }: { fields: PlanField[] }) {
	return (
		<dl className="text-sm">
			{fields.map(({ label, value, quoted }) => (
				<div key={label} className="flex flex-wrap gap-x-2">
					<dt className="text-(--ancharr-secondary) first-letter:uppercase">
						{label}
					</dt>
					<dd className="min-w-0 wrap-anywhere">
						{quoted ? <q>{value}</q> : value}
					</dd>
				</div>
			))}
		</dl>
	);
}

function PlanSide({ title, side }: { title: string; side: PlanSideText }) {
	const { lines, fields } = side;
	return (
		<div className="min-w-0 space-y-1">
			<p className="hub-caption font-semibold">{title}</p>
			{lines.length === 1 ? (
				<p className="text-sm wrap-anywhere">{lines[0]}</p>
			) : (
				lines.length > 0 && (
					<ul className="list-disc space-y-1 pl-5 text-sm wrap-anywhere">
						{lines.map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				)
			)}
			{fields.length > 0 && <PlanFields fields={fields} />}
			{!lines.length && !fields.length && (
				<p className="text-sm">Not read yet</p>
			)}
		</div>
	);
}

/** Now and after for a change the hub makes; the exact values for one the owner makes. */
function PlanSides({ item }: { item: SetupPlanItem }): ReactElement | null {
	const { now, after } = planWords(item);
	const read = [now, after].some((s) => s.lines.length || s.fields.length);
	if (item.status === "manual")
		return read ? <PlanSide title="Enter these values" side={after} /> : null;
	if (!read && itemChoices(item).some((choice) => !choice.chosen))
		return (
			<p className="text-sm">
				Make the choices below. Ancharr then reads what is there now and shows
				what would change.
			</p>
		);
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<PlanSide
				title={item.status === "proposed" ? "Now" : "Before"}
				side={now}
			/>
			<PlanSide title="After" side={after} />
		</div>
	);
}

/** The picks behind one plan item: read as plain words, changed only on request. */
function PlanChoices({
	item,
	plans,
	busy,
	choose,
}: {
	item: SetupPlanItem;
	plans: readonly SetupPlanItem[];
	busy: boolean;
	choose: (
		key: PlanChoice,
		optionId: PlanOption["id"],
		forAll: boolean,
	) => void;
}): ReactElement {
	const id = useId();
	const open = item.status === "proposed";
	const others = otherPicks(item);
	const through = throughChoice(item);
	// The connection is named under the title already; here it is only for changing it.
	const shown = itemChoices(item).filter(
		({ key, options, chosen }) =>
			!(chosen && key === through?.key && options.length === 1),
	);
	return (
		<div className="space-y-2 empty:hidden">
			{shown.map(({ key, label, options, chosen }) => (
				<div key={key} className="space-y-1">
					<p className="text-sm">
						{label}:{" "}
						{chosen ? (
							<q className="wrap-anywhere">{chosen.label.text}</q>
						) : (
							<span className="text-(--ancharr-warning)">
								{options.length
									? "nothing fits by itself. Choose one below."
									: "none available. Add one in that system first."}
							</span>
						)}
					</p>
					{open && options.length > (chosen ? 1 : 0) && (
						<details open={!chosen}>
							<summary className="-my-1.5 cursor-pointer py-3 text-sm text-primary">
								{chosen ? "Change" : "Choose"} {label.toLowerCase()}
							</summary>
							<ChoiceForm
								// A new pick from the server resets the list to it.
								key={chosen?.id ?? "none"}
								id={`${id}-${key}`}
								label={label}
								options={options}
								chosen={chosen?.id ?? null}
								busy={busy}
								others={(optionId) =>
									alsoFits(plans, item.id, key, optionId).length
								}
								onChoose={(optionId, forAll) => choose(key, optionId, forAll)}
							/>
						</details>
					)}
				</div>
			))}
			{others.length > 0 && <PlanFields fields={others} />}
		</div>
	);
}

function ChoiceForm({
	id,
	label,
	options,
	chosen,
	busy,
	others,
	onChoose,
}: {
	id: string;
	label: string;
	options: readonly PlanOption[];
	chosen: PlanOption["id"] | null;
	busy: boolean;
	/** How many other open items the option would also fit. */
	others: (optionId: PlanOption["id"]) => number;
	onChoose: (optionId: PlanOption["id"], forAll: boolean) => void;
}): ReactElement {
	const [picked, setPicked] = useState(chosen);
	const more = picked === null ? 0 : others(picked);
	return (
		<div className="space-y-2 pt-1">
			<Label htmlFor={id}>{label}</Label>
			<select
				id={id}
				className="h-11 w-full min-w-0 rounded-md border bg-background px-3 text-sm"
				value={picked ?? ""}
				onChange={(event) =>
					setPicked(
						// The hub's own id, which may be a number.
						options.find(({ id }) => String(id) === event.target.value)?.id ??
							null,
					)
				}
			>
				{chosen === null && <option value="">Choose one</option>}
				{options.map((option) => (
					<option key={option.id} value={option.id}>
						{option.label.text}
					</option>
				))}
			</select>
			<p className="hub-caption">These names come from your own system.</p>
			<div className="flex flex-wrap gap-2">
				<Button
					type="button"
					variant="outline"
					className="min-h-11"
					disabled={picked === null || picked === chosen}
					aria-disabled={busy}
					onClick={() => picked !== null && onChoose(picked, false)}
				>
					Use this
				</Button>
				{picked !== null && more > 0 && (
					<Button
						type="button"
						variant="outline"
						className="min-h-11"
						aria-disabled={busy}
						onClick={() => onChoose(picked, true)}
					>
						Use for all {more + 1}
					</Button>
				)}
			</div>
		</div>
	);
}

/** Tagging changes who owns a device, so the owner types its exact name. */
function DeviceName({
	device,
	value,
	onChange,
}: {
	device: string;
	value: string;
	onChange: (value: string) => void;
}): ReactElement {
	const id = useId();
	return (
		<div className="space-y-1.5">
			<Label htmlFor={id}>
				<span>
					Type <q className="wrap-anywhere">{device}</q> to include this change
				</span>
			</Label>
			<Input
				id={id}
				className="h-11"
				value={value}
				autoCapitalize="off"
				autoComplete="off"
				spellCheck={false}
				onChange={(event) => onChange(event.target.value)}
			/>
		</div>
	);
}

/** The one combined plan for changes outside Ancharr, decided once for every item in it. */
export function ExternalPlan({
	view,
	send,
}: {
	view: SetupRunView;
	send: Send;
}): ReactElement | null {
	const heading = useRef<HTMLHeadingElement>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [read, setRead] = useState(view.planHash);
	const [begun, setBegun] = useState(view.planHash !== null);
	// Only the very first complete plan counts as the one being read.
	if (!begun && view.planHash) {
		setBegun(true);
		setRead(view.planHash);
	}
	const [names, setNames] = useState<Record<string, string>>({});
	/** The plan as it was when the owner picked something, and what they picked. */
	const [own, setOwn] = useState<{
		plans: SetupPlanItem[];
		itemId: string;
		key: PlanChoice;
	}>();
	if (own) {
		// The owner's own pick needs no warning, unless something else moved with it.
		if (
			view.planHash &&
			onlyOwnPick(own.plans, view.plans, own.itemId, own.key)
		)
			setRead(view.planHash);
		setOwn(undefined);
	}
	if (!view.plans.length) return null;
	const proposed = view.plans.filter((item) => item.status === "proposed");
	const ready = proposed.filter(
		(item) => planOutcome(item, names[item.id]).applicable,
	);
	const confirmNames = Object.fromEntries(
		ready.flatMap((item) =>
			item.options?.confirmDevice ? [[item.id, names[item.id]]] : [],
		),
	);
	const touched = [...new Set(ready.map((item) => systems[item.system]))].join(
		" and ",
	);
	const unready = proposed.length - ready.length;
	const gate = planGate(read, view.planHash);

	async function decide(decision: "approve" | "reject") {
		// Only the plan the owner has read, never whatever a poll brought in since.
		if (busy || gate !== "ready" || !read) return;
		setBusy(true);
		setError("");
		const failed = await send({
			op: "plan",
			runId: view.run.id,
			decision,
			planHash: read,
			...(decision === "approve" && {
				items: ready.map(({ id }) => id),
				...(Object.keys(confirmNames).length > 0 && { confirmNames }),
			}),
		});
		setBusy(false);
		setError(failed ?? "");
		if (!failed) heading.current?.focus();
	}

	async function choose(
		item: SetupPlanItem,
		key: PlanChoice,
		optionId: PlanOption["id"],
		forAll: boolean,
	) {
		if (busy || gate === "changed") return;
		setBusy(true);
		setError("");
		const failed = await send({
			op: "plan-choice",
			runId: view.run.id,
			itemId: item.id,
			...planPick(key, optionId),
			...(forAll && { applyToAll: true }),
		});
		setBusy(false);
		setError(failed ?? "");
		if (failed) return;
		setOwn({ plans: view.plans, itemId: item.id, key });
		// Stay with the item the owner is working on.
		document.getElementById(`setup-plan-${item.id}`)?.focus();
	}

	return (
		<section
			className="hub-card space-y-4"
			aria-labelledby="setup-plan"
			aria-busy={busy}
		>
			<header>
				<h2 id="setup-plan" ref={heading} tabIndex={-1} className="hub-heading">
					Changes to other systems
				</h2>
				<p className="hub-caption">
					These are outside Ancharr. Nothing changes until you approve the whole
					plan, and undoing setup does not reverse them.
				</p>
			</header>
			{proposed.length > 0 && gate === "changed" && (
				<div role="alert" className="setup-card space-y-2">
					<p className="font-medium">The plan changed since you read it.</p>
					<p className="text-sm">
						The new version is below. Read it before you decide.
					</p>
					<Button
						type="button"
						variant="outline"
						className="min-h-11"
						onClick={() => {
							setRead(view.planHash);
							heading.current?.focus();
						}}
					>
						I have read the new plan
					</Button>
				</div>
			)}
			<ol className="space-y-3">
				{view.plans.map((item) => {
					const typed = names[item.id] ?? "";
					const { label, good, reason } = planOutcome(item, typed);
					const open = item.status === "proposed";
					const device = item.options?.confirmDevice;
					const through = throughChoice(item);
					return (
						<li key={item.id} className="setup-card space-y-2">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<h3
									id={`setup-plan-${item.id}`}
									tabIndex={-1}
									className="min-w-0 font-medium wrap-anywhere"
								>
									{planTitle(item, view.work)}
								</h3>
								<span
									className={
										good
											? "hub-status normal-case"
											: "hub-status normal-case warn"
									}
								>
									{label}
								</span>
							</div>
							<p className="hub-caption wrap-anywhere">
								{systems[item.system]}
								{through?.chosen && (
									<>
										: <q>{through.chosen.label.text}</q>
									</>
								)}
							</p>
							{reason && <p className="text-sm wrap-anywhere">{reason}</p>}
							{item.note && (
								<p className="text-sm wrap-anywhere text-(--ancharr-warning)">
									{item.note}
								</p>
							)}
							<PlanSides item={item} />
							<PlanChoices
								item={item}
								plans={view.plans}
								busy={busy}
								choose={(key, optionId, forAll) =>
									void choose(item, key, optionId, forAll)
								}
							/>
							{open && device && (
								<DeviceName
									device={device}
									value={typed}
									onChange={(value) =>
										setNames((all) => ({ ...all, [item.id]: value }))
									}
								/>
							)}
						</li>
					);
				})}
			</ol>
			<CardError id="setup-plan-error" error={error} />
			{proposed.length > 0 &&
				(gate !== "waiting" ? (
					<div className="flex flex-wrap items-center gap-2">
						<p className="w-full text-sm">
							{ready.length > 0
								? `Approve ${plural(ready.length, "change")} in ${touched}. ${ready.length === 1 ? "It is made now and" : "They are made now, one at a time, and"} cannot be undone from here.`
								: "The plan cannot be approved yet. See what each item needs."}
							{ready.length > 0 &&
								unready > 0 &&
								` ${plural(unready, "other item")} ${unready === 1 ? "is not ready and stays" : "are not ready and stay"} open.`}
						</p>
						{ready.length > 0 && (
							<Button
								type="button"
								className="h-auto min-h-11 max-w-full whitespace-normal"
								disabled={gate === "changed"}
								aria-disabled={busy}
								onClick={() => void decide("approve")}
							>
								{busy
									? `Changing ${touched}…`
									: `Approve and change ${touched} now (${ready.length})`}
							</Button>
						)}
						<Button
							type="button"
							variant="outline"
							className="min-h-11"
							disabled={gate === "changed"}
							aria-disabled={busy}
							onClick={() => void decide("reject")}
						>
							Decline the plan
						</Button>
					</div>
				) : (
					<p className="text-sm">
						{proposed.some((item) =>
							itemChoices(item).some((choice) => !choice.chosen),
						)
							? "The plan cannot be approved yet. See what each item needs."
							: "Reading the current state of the other systems. You can approve once that is done."}
					</p>
				))}
		</section>
	);
}
