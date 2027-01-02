import {
	type Dispatch,
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useReducer,
	useRef,
	useState,
} from "react";
import { focusIfLost } from "./dialog-focus";
import {
	initialSampleState,
	openingSampleState,
	SAMPLE_NOW,
	SAMPLE_QUESTIONS,
	type SampleAction,
	type SampleCard,
	type SampleState,
	type SampleTurn,
	sampleBusy,
	sampleHosts,
	sampleReducer,
	sampleZone,
	shownText,
	turnDone,
} from "./hub-ai-sample-model";
import { sourceAge } from "./hub-ai-sources";
import {
	type AssistantContext,
	AssistantContextBanner,
	followDraft,
} from "./hub-assistant";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Send = Dispatch<SampleAction>;
type Card<K extends SampleCard["kind"]> = Extract<SampleCard, { kind: K }>;

/** The example conversation's state. An answer appears word by word, or at once with reduced motion. */
export function useHubAISample(
	initial = initialSampleState,
): [SampleState, Send] {
	const [state, send] = useReducer(sampleReducer, initial);
	const busy = sampleBusy(state);
	useEffect(() => {
		if (!busy) return;
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			send({ type: "finish" });
			return;
		}
		const timer = window.setInterval(() => send({ type: "tick" }), 32);
		return () => window.clearInterval(timer);
	}, [busy]);
	return [state, send];
}

function Row({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex justify-between gap-3 text-sm">
			<dt className="shrink-0 text-muted-foreground">{label}</dt>
			<dd className="text-right wrap-anywhere">{children}</dd>
		</div>
	);
}

function Sources({ sources }: Card<"sources">) {
	return (
		<ul
			className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-2"
			aria-label="Sources"
		>
			{sources.map((source) => (
				<li key={source.key} className="hub-card grid gap-1.5">
					<h3 className="font-semibold">{source.label}</h3>
					<dl className="grid gap-1.5">
						<Row label="Reading">{source.status}</Row>
						<Row label="Source">{source.from}</Row>
						<Row label="Checked">{sourceAge(source.checkedAt, SAMPLE_NOW)}</Row>
					</dl>
					<a className="hub-link justify-self-start" href={source.href}>
						{source.open}
					</a>
				</li>
			))}
		</ul>
	);
}

function RouteForm({
	turn,
	card,
	send,
}: {
	turn: number;
	card: Card<"form">;
	send: Send;
}) {
	const [name, setName] = useState(card.values.name);
	const [hostId, setHostId] = useState(card.values.hostId);
	const field = useRef<HTMLInputElement>(null);
	const id = useId();
	const { error } = card;
	useEffect(() => {
		if (error) field.current?.focus();
	}, [error]);
	if (card.answered)
		return (
			<section className="hub-card grid gap-1.5" aria-labelledby={id}>
				<h3 id={id} className="font-semibold">
					Your answers
				</h3>
				<dl className="grid gap-1.5">
					<Row label="Address">
						{card.values.name}.{sampleZone}
					</Row>
					<Row label="Device">
						{sampleHosts.find((host) => host.id === card.values.hostId)?.name}
					</Row>
				</dl>
			</section>
		);
	return (
		<form
			className="hub-card grid gap-3"
			aria-labelledby={id}
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				send({ type: "answer", turn, values: { name, hostId } });
			}}
		>
			<h3 id={id} className="font-semibold">
				New private address
			</h3>
			<div className="grid gap-1.5">
				<Label htmlFor={`${id}-name`}>Name before .{sampleZone}</Label>
				<Input
					ref={field}
					id={`${id}-name`}
					className="min-h-11"
					autoCapitalize="none"
					autoComplete="off"
					spellCheck={false}
					value={name}
					aria-invalid={error?.field === "name" || undefined}
					aria-describedby={error ? `${id}-error` : undefined}
					onChange={(event) => setName(event.target.value)}
				/>
			</div>
			<fieldset className="grid gap-1.5">
				<legend className="mb-1.5 text-sm font-medium">
					Where does Jellyfin run?
				</legend>
				{sampleHosts.map((host) => (
					<label
						key={host.id}
						className="flex min-h-11 items-center gap-3 rounded-md border px-3 py-1.5 has-checked:border-primary has-checked:bg-accent"
					>
						<input
							type="radio"
							className="size-4 accent-primary"
							name={`${id}-host`}
							value={host.id}
							checked={hostId === host.id}
							onChange={() => setHostId(host.id)}
						/>
						<span className="min-w-0">
							{host.name}
							<span className="hub-caption block">{host.role}</span>
						</span>
					</label>
				))}
			</fieldset>
			{error && (
				<p id={`${id}-error`} role="alert" className="text-sm text-destructive">
					{error.message}
				</p>
			)}
			<Button type="submit" className="min-h-11">
				Continue
			</Button>
		</form>
	);
}

function PlanReview({
	turn,
	card: { plan, status },
	send,
}: {
	turn: number;
	card: Card<"plan">;
	send: Send;
}) {
	const id = useId();
	return (
		<section
			className="hub-card grid gap-2 border-(--ancharr-purple)"
			aria-labelledby={id}
		>
			<h3 id={id} className="font-semibold">
				{status === "pending"
					? `${plan.changes.length} changes wait for you`
					: `Plan for ${plan.address}`}
			</h3>
			<dl className="grid gap-1.5">
				{plan.changes.map(({ system, change }) => (
					<Row key={system} label={system}>
						{change}
					</Row>
				))}
				<Row label="Seen from">{plan.seenFrom}</Row>
				<Row label="Plan">
					<code>{plan.hash}</code>
				</Row>
			</dl>
			{status === "pending" ? (
				<div className="flex flex-wrap gap-2">
					<Button
						type="button"
						className="min-h-11"
						aria-label={`Approve ${plan.address} in the example`}
						onClick={() => send({ type: "approve", turn, hash: plan.hash })}
					>
						Approve
					</Button>
					<Button
						type="button"
						variant="outline"
						className="min-h-11"
						aria-label={`Decline ${plan.address}`}
						onClick={() => send({ type: "decline", turn })}
					>
						Decline
					</Button>
				</div>
			) : (
				<p className="flex flex-wrap items-center gap-2">
					<span className="hub-status normal-case">
						{status === "approved" ? "Approved in the example" : "Declined"}
					</span>
					<span className="hub-caption">
						{status === "approved"
							? "No real change was made. The address exists only in this tab."
							: "Nothing was changed."}
					</span>
				</p>
			)}
		</section>
	);
}

function Turn({ turn, send }: { turn: SampleTurn; send: Send }) {
	if (turn.role === "user")
		return (
			<div
				data-turn
				className="max-w-[88%] justify-self-end rounded-2xl rounded-br-sm bg-accent px-3.5 py-2 wrap-anywhere"
			>
				<span className="sr-only">You asked: </span>
				{turn.text}
				{turn.context && (
					<span className="hub-caption block">About {turn.context}</span>
				)}
			</div>
		);
	const done = turnDone(turn);
	const { card } = turn;
	return (
		<article
			data-turn
			tabIndex={-1}
			aria-label="Answer"
			aria-busy={!done}
			className="grid gap-2 rounded-md outline-offset-4 [&>p]:max-w-prose focus-visible:outline-2 focus-visible:outline-ring"
		>
			{turn.note && (
				<span className="hub-status justify-self-start normal-case">
					{turn.note}
				</span>
			)}
			{/* Shown word by word, but read out once and whole. */}
			<p aria-hidden>{shownText(turn)}</p>
			<p className="sr-only">{turn.text}</p>
			{done && card?.kind === "sources" && <Sources {...card} />}
			{done && card?.kind === "form" && (
				<RouteForm turn={turn.id} card={card} send={send} />
			)}
			{done && card?.kind === "plan" && (
				<PlanReview turn={turn.id} card={card} send={send} />
			)}
		</article>
	);
}

/**
 * The example conversation. It shows the state it is given and reports every control as an
 * action; it holds no data of its own beyond what is being typed.
 */
export function HubAISampleConversation({
	state,
	send,
	draft: handed = "",
	draftId,
	context,
	onClearContext,
	onAttachContext,
	onConsumeHandoff,
}: {
	state: SampleState;
	send: Send;
	/** A question drafted elsewhere; the visitor still sends it. */
	draft?: string;
	/** New with every handoff, so the same draft can be handed over twice. */
	draftId?: number;
	/** The page the visitor is on; absent once they cleared it. */
	context?: AssistantContext;
	onClearContext?: () => void;
	onAttachContext?: () => void;
	/** The handed-over question was sent, so it must not come back. */
	onConsumeHandoff?: () => void;
}): ReactElement {
	const [draft, setDraft] = useState(handed);
	const lastDraftId = useRef(draftId);
	useEffect(() => {
		if (draftId === lastDraftId.current) return;
		lastDraftId.current = draftId;
		// Opened without a question, it keeps what the visitor was typing.
		if (handed) setDraft(handed);
	}, [handed, draftId]);
	const lastContext = useRef(context);
	useEffect(() => {
		const previous = lastContext.current;
		lastContext.current = context;
		if (previous !== context)
			setDraft((text) => followDraft(text, previous, context));
	}, [context]);
	const log = useRef<HTMLDivElement>(null);
	const end = useRef<HTMLDivElement>(null);
	const composer = useRef<HTMLFormElement>(null);
	const { turns } = state;
	const opening = useRef(turns);
	useEffect(() => {
		const visible = globalThis.visualViewport;
		if (!visible) return;
		const raise = () => {
			// Zoomed in, the rest of the page is out of view, not covered.
			const covered =
				visible.scale > 1
					? 0
					: window.innerHeight - visible.offsetTop - visible.height;
			composer.current?.parentElement?.style.setProperty(
				"--keyboard",
				`${Math.max(0, covered)}px`,
			);
		};
		raise();
		visible.addEventListener("resize", raise);
		visible.addEventListener("scroll", raise);
		return () => {
			visible.removeEventListener("resize", raise);
			visible.removeEventListener("scroll", raise);
		};
	}, []);
	// New words and cards keep the end in view; a control that an answer replaced hands focus to that answer.
	useEffect(() => {
		// A conversation the page opens with is read from its start.
		if (
			!turns.length ||
			turns === opening.current ||
			turns === openingSampleState.turns
		)
			return;
		end.current?.scrollIntoView({ block: "end" });
		focusIfLost(
			log.current?.querySelector<HTMLElement>(":scope > :last-child") ?? null,
		);
	}, [turns]);
	const ask = (text: string) =>
		send({ type: "ask", text, context: context?.scopeLabel });

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="hub-caption min-w-0 flex-1 basis-48">
					Example conversation. No AI model is used; every answer, form and
					approval uses example data and stays in this tab.
				</p>
				<Button
					type="button"
					variant="ghost"
					className="min-h-11"
					onClick={() => send({ type: "reset" })}
				>
					Start over
				</Button>
			</div>
			<div
				ref={end}
				className={`ask-thread grid gap-3 ${turns.length ? "@3xl:grid-cols-[minmax(0,1fr)_20rem] @3xl:gap-6" : ""}`}
			>
				<div
					ref={log}
					role="log"
					aria-label="Example conversation"
					className="grid content-start gap-3 empty:hidden"
				>
					{turns.map((turn) => (
						<Turn key={turn.id} turn={turn} send={send} />
					))}
				</div>
				<div className="grid content-start gap-3 @3xl:sticky @3xl:top-4 @3xl:self-start">
					{/* biome-ignore lint/a11y/useSemanticElements: a fieldset would also need a visible legend */}
					<div
						role="group"
						aria-label="Example questions"
						className="grid gap-2"
					>
						{SAMPLE_QUESTIONS.map((question) => (
							<Button
								key={question}
								type="button"
								variant="outline"
								className="h-auto min-h-11 justify-start text-left whitespace-normal"
								onClick={() => ask(question)}
							>
								{question}
							</Button>
						))}
					</div>
					{(context || onAttachContext) && (
						<AssistantContextBanner
							context={context}
							note="This is all the example attaches to a question. Nothing leaves this tab."
							onClear={onClearContext}
							onAttach={onAttachContext}
						/>
					)}
				</div>
			</div>
			<form
				ref={composer}
				className="ask-composer flex gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (!draft.trim()) return;
					ask(draft);
					setDraft("");
					onConsumeHandoff?.();
				}}
			>
				<Input
					className="min-h-11"
					aria-label="Your question"
					placeholder={
						context
							? `Ask about ${context.scopeLabel}`
							: "Ask about the example hub"
					}
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
				/>
				<Button type="submit" className="min-h-11">
					Ask
				</Button>
			</form>
		</div>
	);
}

/** The example conversation with its own state, as the sample hub mounts it. */
export default function HubAISample({
	opened,
	...props
}: Omit<Parameters<typeof HubAISampleConversation>[0], "state" | "send"> & {
	/** Open with an example already under way, to show what a conversation looks like. */
	opened?: boolean;
}): ReactElement {
	const [state, send] = useHubAISample(
		opened ? openingSampleState : initialSampleState,
	);
	// The conversation opened on another page comes along; an empty one shows nothing here.
	useEffect(() => {
		if (opened) send({ type: "open" });
	}, [opened, send]);
	return <HubAISampleConversation state={state} send={send} {...props} />;
}
