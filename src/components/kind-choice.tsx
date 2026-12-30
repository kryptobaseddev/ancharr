import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { array, object, oneOf, string, uuid } from "#/lib/checks";
import {
	type HomeKind,
	homeKinds,
	inItsWords,
} from "#/lib/discovery/self-description";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** What Ancharr answers to a change that an administrator proposes and approves. */
export const receipt = object({
	job: object({
		id: uuid(),
		planHash: string().length(64),
		status: oneOf(["pending", "succeeded"]),
		/** The journal; its "verify" step is when the server read the change back. */
		steps: array(
			object({ name: string(), status: string(), createdAt: string() }),
		).optional(),
	}),
});

/** The reason to show, or null when the session has ended. */
export class KindProblem extends Error {
	constructor(
		readonly text: string | null,
		/** Somebody else was first, so what the page shows is old. */
		readonly outdated = false,
	) {
		super(text ?? "Signed out");
	}
}

async function send(command: object, otherwise: string) {
	try {
		return receipt.parse(await sessionRequest<unknown>("/api/actions", command))
			.job;
	} catch (error) {
		const status = error instanceof Response ? error.status : 0;
		throw new KindProblem(
			status === 401
				? null
				: status === 400
					? "This cannot be saved as a kind. Use a short, plain name."
					: status === 409
						? "This device has changed meanwhile. Nothing was saved. Reload the page and try again."
						: otherwise,
		);
	}
}

/** Save the kind as the administrator's own word. Returns the change, for its undo. */
export async function saveKind(id: string, role: string): Promise<string> {
	const unsure =
		"Could not confirm that this was saved. Reload the page to see.";
	const { id: job, planHash } = await send(
		{ action: "kb_save", input: { host: { id, role } } },
		"Nothing was saved. Try again in a moment.",
	);
	const done = await send({ approve: job, planHash }, unsure);
	if (done.id !== job || done.status !== "succeeded")
		throw new KindProblem(unsure);
	return job;
}

/**
 * Undo a save and read the records again. Returns why not when the device has changed since; the
 * records are read then too, so the page shows what is recorded now.
 */
export async function undoKind(
	job: string,
	refresh: () => Promise<void>,
): Promise<string | null> {
	try {
		await sendUndo(job);
	} catch (error) {
		if (!(error instanceof KindProblem && error.outdated)) throw error;
		await refresh();
		return error.text;
	}
	await refresh();
	return null;
}

async function sendUndo(job: string): Promise<void> {
	try {
		await sessionRequest("/api/actions", { undo: job });
	} catch (error) {
		const status = error instanceof Response ? error.status : 0;
		throw new KindProblem(
			status === 401
				? null
				: status === 409
					? "This device has changed since, so nothing was undone."
					: "Could not confirm the undo. Reload the page to see.",
			status === 409,
		);
	}
}

/** Lets an administrator say what a device is, in one press and with an undo. */
export function KindChoice({
	hostId,
	kind: present,
	unknown,
	proposed,
	change,
	onSaved,
	onUnauthorized,
}: {
	hostId: string;
	/** What is recorded now. */
	kind: string;
	/** Nobody has said yet what it is. */
	unknown: boolean;
	/** What the device says it is: offered, never taken as the answer. */
	proposed?: { kind?: HomeKind; product?: string };
	/** The page's own button that asks to change a kind that is recorded. */
	change?: {
		asked: boolean;
		button: RefObject<HTMLButtonElement | null>;
		onDone: () => void;
	};
	/** Read the records again, after a save and after an undo. */
	onSaved: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [other, setOther] = useState(false);
	const wordPanel = useId();
	const [word, setWord] = useState("");
	const [busyState, setBusy] = useState(false);
	const online = useOnlineStatus();
	const busy = busyState || !online;
	const [saved, setSaved] = useState<{ job: string; kind: string }>();
	const [refused, setRefused] = useState(false);
	const [problem, setProblem] = useState("");
	const place = useRef<HTMLElement>(null);
	const pressed = useRef(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the pressed button is gone after each of these changes
	useEffect(() => {
		if (pressed.current || change?.asked)
			(place.current ?? change?.button.current)?.focus();
	}, [open, saved, change?.asked]);

	const changing = !!change?.asked && !unknown;
	if (!unknown && !saved && !changing && !refused) return null;
	const offered = proposed?.kind;
	const words = inItsWords({
		kind: offered ?? null,
		product: proposed?.product ?? null,
	});
	const choosing = changing || (open && !saved);
	// The change stands whether or not the page can read it back now.
	const refresh = () => onSaved().catch(() => undefined);

	async function run(work: () => Promise<void>) {
		if (!online) return;
		pressed.current = true;
		setBusy(true);
		setRefused(false);
		setProblem("");
		try {
			await work();
		} catch (error) {
			const text = error instanceof KindProblem ? error.text : String(error);
			if (text === null) onUnauthorized();
			else setProblem(text);
		} finally {
			setBusy(false);
		}
	}
	const choose = (kind: string) =>
		run(async () => {
			const job = await saveKind(hostId, kind);
			setSaved({ job, kind });
			setOpen(false);
			setOther(false);
			setWord("");
			change?.onDone();
			await refresh();
		});
	function keep() {
		pressed.current = true;
		setRefused(false);
		setProblem("");
		change?.onDone();
	}
	function chooseWord() {
		if (!word.trim() || busy) return;
		if (changing && word.trim() === present) keep();
		else void choose(word.trim());
	}

	return (
		<section
			ref={place}
			tabIndex={-1}
			aria-labelledby="kind-choice-heading"
			aria-busy={busy}
			className="hub-card space-y-3"
		>
			<h2 id="kind-choice-heading" className="hub-heading">
				{choosing
					? "What is this?"
					: saved
						? "Kind saved"
						: unknown
							? "Next step"
							: "Not undone"}
			</h2>
			{saved && !choosing ? (
				<>
					<output className="hub-caption block wrap-anywhere">
						Recorded as {saved.kind}. Ancharr keeps your answer.
					</output>
					<Button
						type="button"
						variant="outline"
						className="h-11 w-full"
						disabled={busy}
						onClick={() =>
							void run(async () => {
								const reason = await undoKind(saved.job, refresh);
								setSaved(undefined);
								setRefused(reason !== null);
								setProblem(reason ?? "");
							})
						}
					>
						Undo
					</Button>
				</>
			) : choosing ? (
				<>
					<div className="grid grid-cols-2 gap-2">
						{homeKinds
							.filter((kind) => !changing || kind !== present)
							.map((kind) => (
								<Button
									key={kind}
									type="button"
									variant="outline"
									className="h-auto min-h-11 whitespace-normal"
									disabled={busy}
									onClick={() => void choose(kind)}
								>
									{kind}
								</Button>
							))}
						<Button
							type="button"
							variant="outline"
							className="col-span-2 h-auto min-h-11 whitespace-normal"
							aria-expanded={other}
							aria-controls={other ? wordPanel : undefined}
							disabled={busy}
							onClick={() => setOther(!other)}
						>
							Something else
						</Button>
					</div>
					{other && (
						<div id={wordPanel} className="space-y-2">
							<Label htmlFor="kind-choice-word">In your own words</Label>
							<Input
								id="kind-choice-word"
								className="h-11"
								value={word}
								maxLength={40}
								placeholder="Doorbell"
								onChange={(event) => setWord(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Enter") return;
									// Adding a device shows this inside a form of its own.
									event.preventDefault();
									chooseWord();
								}}
							/>
							<Button
								type="button"
								className="h-11 w-full"
								disabled={busy || !word.trim()}
								onClick={chooseWord}
							>
								Save
							</Button>
						</div>
					)}
					{changing && (
						<Button
							type="button"
							variant="ghost"
							className="h-auto min-h-11 w-full whitespace-normal wrap-anywhere"
							disabled={busy}
							onClick={keep}
						>
							Keep {present}
						</Button>
					)}
				</>
			) : !unknown ? (
				<p className="hub-caption wrap-anywhere">
					It is recorded as {present}.
				</p>
			) : (
				<>
					<p className="hub-caption wrap-anywhere">
						{words
							? `${words}. That is the device's own word, and nobody has confirmed it.`
							: "Ancharr could not tell what kind of device this is."}
					</p>
					{offered && (
						<Button
							type="button"
							className="h-auto min-h-12 w-full whitespace-normal"
							disabled={busy}
							onClick={() => void choose(offered)}
						>
							Yes, save as {offered}
						</Button>
					)}
					<Button
						type="button"
						variant={offered ? "outline" : "default"}
						className="h-12 w-full"
						disabled={busy}
						onClick={() => {
							pressed.current = true;
							setOpen(true);
						}}
					>
						{offered ? "It is something else" : "Say what it is"}
					</Button>
				</>
			)}
			{problem && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{problem}
				</p>
			)}
		</section>
	);
}
