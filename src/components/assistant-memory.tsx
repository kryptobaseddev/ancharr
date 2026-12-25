import { type ReactElement, useCallback, useEffect, useState } from "react";
import type { MemoryItem } from "#/lib/kb/akb/memory.server";
import { UNCONFIRMED } from "#/lib/kb/unconfirmed";
import { requestKnowledge } from "./knowledge-import-review";
import { Button } from "./ui/button";

const textOf = (item: MemoryItem) =>
	item.kind === "answer" ? item.answer : item.value;

/** The request that saves an item with this text, as the owner's own. */
export function saveBody(item: MemoryItem, text: string): object {
	const expected = item.citation;
	return item.kind === "answer"
		? {
				action: "change-answer",
				questionId: item.questionId,
				answer: text,
				expected,
			}
		: { action: "set-preference", topic: item.topic, value: text, expected };
}

export function forgetBody(item: MemoryItem): object {
	return {
		action: "forget",
		item:
			item.kind === "answer"
				? { questionId: item.questionId }
				: { topic: item.topic },
		expected: item.citation,
	};
}

/** One thing the assistant remembers: what, who said it and when. */
export function MemoryEntry({
	item,
	busy,
	onSend,
}: {
	item: MemoryItem;
	busy: boolean;
	onSend: (body: object, done: string) => void;
}): ReactElement {
	const [draft, setDraft] = useState<string>();
	const [sure, setSure] = useState(false);
	const label =
		item.kind === "answer" ? item.question : item.topic.replaceAll("-", " ");
	return (
		<li className="space-y-2 py-4 wrap-anywhere">
			<p className="text-sm text-(--ancharr-secondary)">{label}</p>
			{draft === undefined ? (
				<p className="whitespace-pre-line">{textOf(item)}</p>
			) : (
				<textarea
					aria-label={`Change: ${label}`}
					className="min-h-24 w-full rounded-lg border bg-background p-3"
					maxLength={item.kind === "answer" ? 8000 : 2000}
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
				/>
			)}
			<p className="hub-caption">
				{item.from === "owner"
					? `Said by ${item.by ?? "an administrator"}`
					: `Noted by the assistant · ${UNCONFIRMED}`}{" "}
				· {new Date(item.at).toLocaleString()}
			</p>
			<div className="flex flex-wrap gap-2">
				{draft !== undefined ? (
					<>
						<Button
							className="h-11"
							disabled={busy || !draft.trim()}
							onClick={() => onSend(saveBody(item, draft), "Saved as yours.")}
						>
							Save
						</Button>
						<Button
							className="h-11"
							variant="outline"
							onClick={() => setDraft(undefined)}
						>
							Cancel
						</Button>
					</>
				) : (
					<>
						{item.from === "assistant" && (
							<Button
								className="h-11"
								disabled={busy}
								aria-label={`Confirm: ${label}`}
								onClick={() =>
									onSend(
										saveBody(item, textOf(item)),
										"Confirmed. This is now yours.",
									)
								}
							>
								Confirm
							</Button>
						)}
						<Button
							className="h-11"
							variant="outline"
							disabled={busy}
							aria-label={`Edit: ${label}`}
							onClick={() => setDraft(textOf(item))}
						>
							Edit
						</Button>
						<Button
							className="h-11"
							variant="outline"
							disabled={busy}
							aria-label={`Delete: ${label}`}
							onClick={() =>
								sure
									? onSend(
											forgetBody(item),
											"Deleted. The assistant no longer uses it and cannot note it again.",
										)
									: setSure(true)
							}
						>
							{sure ? "Delete, with no undo" : "Delete"}
						</Button>
					</>
				)}
			</div>
		</li>
	);
}

/** Everything Ancharr's assistants remember about how the owners want things. */
export function AssistantMemory({
	onUnauthorized,
}: {
	onUnauthorized: () => void;
}): ReactElement {
	const [items, setItems] = useState<MemoryItem[]>();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");

	const load = useCallback(async () => {
		const response = await requestKnowledge("?format=memory");
		setItems(((await response.json()) as { items: MemoryItem[] }).items);
	}, []);
	const failed = useCallback(
		(error: unknown, text: string) => {
			if (error instanceof Response && error.status === 401) onUnauthorized();
			else setNotice(text);
		},
		[onUnauthorized],
	);
	useEffect(() => {
		load().catch((error: unknown) =>
			failed(error, "Could not load what the assistant remembers."),
		);
	}, [load, failed]);

	async function send(body: object, done: string) {
		setBusy(true);
		setNotice("");
		try {
			await requestKnowledge("", JSON.stringify(body));
			await load();
			setNotice(done);
		} catch (error) {
			failed(
				error,
				error instanceof Response && error.status === 409
					? "This has changed since. Look at it again."
					: "Could not save this. Nothing may have changed.",
			);
			await load().catch(() => undefined);
		} finally {
			setBusy(false);
		}
	}

	return (
		<details className="hub-card">
			<summary className="min-h-11 cursor-pointer">
				What the assistant remembers{items && ` · ${items.length}`}
			</summary>
			<p className="mt-2 text-sm text-(--ancharr-secondary)">
				Your answers and preferences, shared by all administrators. A preference
				never turns off a check or replaces your approval.
			</p>
			<output className="block text-sm text-primary empty:hidden">
				{busy ? "Working…" : notice}
			</output>
			{items?.length === 0 && (
				<p className="py-4 text-sm text-muted-foreground">Nothing yet</p>
			)}
			<ul className="divide-y">
				{items?.map((item) => (
					<MemoryEntry
						key={item.citation}
						item={item}
						busy={busy}
						onSend={(body, done) => void send(body, done)}
					/>
				))}
			</ul>
		</details>
	);
}
