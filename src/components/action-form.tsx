import { ChevronDown } from "lucide-react";
import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { OWNER_FORM_ACTION, type OwnerForm } from "#/lib/mcp/owner-form";
import { type Job, showHidden } from "./action-journal";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Message = {
	role: string;
	parts: {
		type: string;
		name?: string;
		id?: string;
		toolCallId?: string;
		content?: unknown;
		state?: string;
	}[];
};

function parseForm(content: unknown): OwnerForm | undefined {
	if (typeof content !== "string") return undefined;
	try {
		const form = JSON.parse(content) as Partial<OwnerForm> | null;
		return form &&
			typeof form.action === "string" &&
			typeof form.question === "string" &&
			Array.isArray(form.fields) &&
			form.values &&
			typeof form.values === "object"
			? (form as OwnerForm)
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The forms the assistant asked for since the owner's last question, each once, read from the
 * hub's own tool results and never from the answer's text.
 */
export function turnForms(
	messages: readonly Message[],
	last: number,
): (OwnerForm & { key: string })[] {
	let since = 0;
	for (let index = last; index >= 0; index -= 1)
		if (messages[index].role === "user") {
			since = index + 1;
			break;
		}
	const turn = messages.slice(since, last + 1).flatMap(({ parts }) => parts);
	const asked = new Set(
		turn.flatMap((part) =>
			part.type === "tool-call" && part.name === OWNER_FORM_ACTION
				? [part.toolCallId ?? part.id]
				: [],
		),
	);
	return turn.flatMap((part) => {
		if (part.type !== "tool-result" || part.state === "error") return [];
		const key = part.toolCallId;
		if (!key || !(part.name === OWNER_FORM_ACTION || asked.has(key))) return [];
		const form = parseForm(part.content);
		return form ? [{ ...form, key }] : [];
	});
}

/** A field's name as a person reads it: hostName and host_name both become "Host name". */
export const fieldLabel = (name: string) =>
	name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.toLowerCase()
		.replace(/^./, (first) => first.toUpperCase());

type Plain = string | number | boolean | null | undefined;
const plain = (value: unknown): value is Plain =>
	value === null || typeof value !== "object";
/** A plain value in words. */
const said = (value: Plain) =>
	value === null || value === undefined || value === ""
		? "Not set"
		: value === true
			? "Yes"
			: value === false
				? "No"
				: String(value);

function holdsHidden(value: unknown): boolean {
	if (typeof value === "string") return showHidden(value).found;
	if (!value || typeof value !== "object") return false;
	return Object.entries(value).some(
		([name, inner]) => showHidden(name).found || holdsHidden(inner),
	);
}

/** One named row for each value. A record or a list of records is a group of its own rows. */
function Rows({ value }: { value: object }): ReactElement {
	const numbered = Array.isArray(value);
	return (
		<dl className="grid gap-1.5 text-sm">
			{Object.entries(value).map(([name, inner]) => {
				const label = showHidden(
					numbered ? String(Number(name) + 1) : fieldLabel(name),
				).text;
				const list = Array.isArray(inner) && inner.every(plain);
				return plain(inner) || list ? (
					<div key={name} className="flex justify-between gap-3">
						<dt className="shrink-0 text-muted-foreground">{label}</dt>
						<dd className="min-w-0 text-right whitespace-pre-wrap wrap-anywhere">
							{
								showHidden(
									list
										? (inner as Plain[]).map(said).join(", ") || "None"
										: said(inner as Plain),
								).text
							}
						</dd>
					</div>
				) : (
					<div key={name} className="grid gap-1.5">
						<dt className="text-muted-foreground">{label}</dt>
						<dd className="border-l pl-3">
							<Rows value={inner as object} />
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

/**
 * The values of a plan as the owner should read them before approving: one named row for each,
 * records inside records as rows of their own, and nothing hidden left hidden.
 */
export function PlanValues({ value }: { value: unknown }): ReactElement {
	return (
		<>
			{!plain(value) && Object.keys(value as object).length ? (
				<Rows value={value as object} />
			) : (
				<p className="text-sm whitespace-pre-wrap wrap-anywhere">
					{plain(value) ? showHidden(said(value)).text : "Nothing"}
				</p>
			)}
			{holdsHidden(value) && (
				<p className="text-sm text-(--ancharr-warning)">
					This holds hidden characters that can change how text reads. Each is
					written out as ⟦U+…⟧ here.
				</p>
			)}
		</>
	);
}

/** What the owner has said about one field. Empty means they said nothing. */
type Entry = string;

/**
 * One change asked as a form. Its fields are the change's own input schema. Sending files the
 * answers as the assistant's plan, which the hub checks against the same schema; the plan then
 * waits on the usual approval card, shown here in the form's place. Nothing the owner did not
 * fill in or choose is sent.
 */
export function ActionFormCard({
	form,
	disabled = false,
	file,
	review,
}: {
	form: OwnerForm;
	/** Offline: nothing can be sent. */
	disabled?: boolean;
	/** Files the answers as a plan and gives its job back. */
	file: (
		input: Record<string, string | number | boolean>,
	) => Promise<{ job: Job }>;
	/** The approval card of a filed plan, by its id. */
	review: (id: string) => ReactNode;
}): ReactElement {
	const id = useId();
	const card = useRef<HTMLElement>(null);
	const [entries, setEntries] = useState<Record<string, Entry>>(() =>
		Object.fromEntries(
			form.fields.map(({ name }) => {
				const known = form.values[name];
				return [name, known === undefined ? "" : String(known)];
			}),
		),
	);
	const [filed, setFiled] = useState<string>();
	const [problem, setProblem] = useState<{ field?: string; text: string }>();
	const [busy, setBusy] = useState(false);
	/** Set at once, so a second press in the same moment cannot send twice. */
	const sending = useRef(false);
	const wasFiled = useRef(filed);
	useEffect(() => {
		// The form's controls are gone; the card takes focus and its plan is read out.
		if (filed && !wasFiled.current) card.current?.focus();
		wasFiled.current = filed;
	}, [filed]);
	useEffect(() => {
		if (problem?.field)
			document.getElementById(`${id}-f-${problem.field}`)?.focus();
	}, [problem, id]);

	async function send() {
		const input: Record<string, string | number | boolean> = {};
		for (const { name, kind, required } of form.fields) {
			const entry = entries[name].trim();
			if (entry === "") {
				// Left alone, a field is not part of the change: a switch nobody touched is not "off".
				if (required)
					return setProblem({
						field: name,
						text:
							kind === "toggle" || kind === "choice"
								? `Choose ${fieldLabel(name)}.`
								: `Fill in ${fieldLabel(name)}.`,
					});
			} else if (kind === "toggle") input[name] = entry === "true";
			else if (kind === "number") {
				if (!Number.isFinite(Number(entry)))
					return setProblem({
						field: name,
						text: `${fieldLabel(name)} must be a number.`,
					});
				input[name] = Number(entry);
			} else input[name] = entry;
		}
		if (sending.current || disabled) return;
		sending.current = true;
		setBusy(true);
		setProblem(undefined);
		try {
			setFiled((await file(input)).job.id);
		} catch (error) {
			const said =
				error instanceof Response
					? ((await error.json().catch(() => null)) as {
							error?: unknown;
						} | null)
					: null;
			const failed = "Ancharr did not accept these answers.";
			setProblem({
				text:
					typeof said?.error === "string" ? `${failed} ${said.error}.` : failed,
			});
		} finally {
			sending.current = false;
			setBusy(false);
		}
	}

	const question = showHidden(form.question);
	const select =
		"h-11 w-full appearance-none rounded-md border border-input bg-transparent pr-10 pl-3 text-base md:text-sm dark:bg-input/30";
	return (
		<section
			ref={card}
			tabIndex={-1}
			className="grid gap-3 outline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
			aria-labelledby={`${id}-card`}
			data-action-form={form.action}
		>
			{filed ? (
				<>
					<p id={`${id}-card`} className="hub-caption">
						Filed as a plan. Nothing changes until you approve it.
					</p>
					{review(filed)}
				</>
			) : (
				<form
					className="hub-card grid gap-3"
					noValidate
					onSubmit={(event) => {
						event.preventDefault();
						void send();
					}}
				>
					<p id={`${id}-card`} className="font-semibold">
						{question.text}
					</p>
					{question.found && (
						<p className="text-sm text-(--ancharr-warning)">
							The question above holds hidden characters that can change how it
							reads. Each is written out as ⟦U+…⟧ here.
						</p>
					)}
					{form.fields.map(({ name, kind, hint, required, options }) => {
						// Apart from the card's own ids, whatever a field is called.
						const fieldId = `${id}-f-${name}`;
						const invalid = problem?.field === name || undefined;
						// An input shows its value as it is, so a hidden character is written out below it.
						const written = showHidden(entries[name]);
						const describedBy =
							[
								hint && `${fieldId}-hint`,
								written.found && `${fieldId}-hidden`,
								invalid && `${id}-problem`,
							]
								.filter(Boolean)
								.join(" ") || undefined;
						const choices =
							kind === "toggle"
								? [
										["true", "Yes"],
										["false", "No"],
									]
								: options?.map((option) => [option, option]);
						const common = {
							id: fieldId,
							value: entries[name],
							"aria-invalid": invalid,
							"aria-describedby": describedBy,
							onChange: (event: { target: { value: string } }) =>
								setEntries((current) => ({
									...current,
									[name]: event.target.value,
								})),
						};
						return (
							<div key={name} className="grid gap-1.5">
								<Label htmlFor={fieldId}>
									{fieldLabel(name)}
									{!required && (
										<span className="font-normal text-muted-foreground">
											optional
										</span>
									)}
								</Label>
								{choices ? (
									<div className="relative">
										<select className={select} {...common}>
											<option value="">
												{required ? "Choose…" : "Leave as it is"}
											</option>
											{choices.map(([value, text]) => (
												<option key={value} value={value}>
													{text}
												</option>
											))}
										</select>
										<ChevronDown
											aria-hidden
											className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground"
										/>
									</div>
								) : (
									<Input
										className="min-h-11"
										inputMode={kind === "number" ? "decimal" : undefined}
										autoComplete="off"
										{...common}
									/>
								)}
								{hint && (
									<p id={`${fieldId}-hint`} className="hub-caption">
										{hint}
									</p>
								)}
								{written.found && (
									<p
										id={`${fieldId}-hidden`}
										className="text-sm wrap-anywhere text-(--ancharr-warning)"
									>
										This holds hidden characters: {written.text}
									</p>
								)}
							</div>
						);
					})}
					<p className="hub-caption">
						Continue files the exact plan for your approval. What you leave
						empty is not part of it.
					</p>
					<Button
						type="submit"
						className="min-h-11"
						disabled={busy || disabled}
					>
						{busy ? "Checking…" : "Continue"}
					</Button>
					{problem && (
						<p
							id={`${id}-problem`}
							role="alert"
							className="text-sm text-destructive"
						>
							{showHidden(problem.text).text}
						</p>
					)}
					{disabled && (
						<p className="hub-caption">
							You are offline. Reconnect to continue.
						</p>
					)}
				</form>
			)}
		</section>
	);
}
