import { Plus, Search } from "lucide-react";
import {
	type ReactElement,
	useCallback,
	useEffect,
	useId,
	useState,
} from "react";
import type { MemoryItem } from "#/lib/kb/akb/memory.server";
import { UNCONFIRMED } from "#/lib/kb/unconfirmed";
import { useOnlineStatus } from "#/lib/offline-status";
import { requestKnowledge } from "./knowledge-import-review";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const textOf = (item: MemoryItem) =>
	item.kind === "answer" ? item.answer : item.value;

export type MemoryFilter = "all" | "preference" | "answer" | "unconfirmed";

/** Normalize a human label into a valid preference topic slug (lowercase words joined by dashes). */
export function normalizePreferenceTopic(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}

/** The request that creates a brand-new preference without overwriting an existing one. */
export function newPreferenceBody(topic: string, value: string): object {
	return {
		action: "set-preference",
		topic: normalizePreferenceTopic(topic),
		value: value.trim(),
		expected: null,
	};
}

/** Client-side filter over memory entries by kind/trust and search text. */
export function filterMemoryItems(
	items: readonly MemoryItem[],
	filter: MemoryFilter,
	query: string,
): MemoryItem[] {
	const term = query.trim().toLowerCase();
	return items.filter((item) => {
		if (filter === "preference" && item.kind !== "preference") return false;
		if (filter === "answer" && item.kind !== "answer") return false;
		if (filter === "unconfirmed" && item.from !== "assistant") return false;
		if (!term) return true;
		const haystack =
			item.kind === "answer"
				? `${item.question} ${item.answer} ${item.by ?? ""}`
				: `${item.topic} ${item.topic.replaceAll("-", " ")} ${item.value} ${item.by ?? ""}`;
		return haystack.toLowerCase().includes(term);
	});
}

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
	const [busyState, setBusy] = useState(false);
	const online = useOnlineStatus();
	const busy = busyState || !online;
	const [notice, setNotice] = useState("");
	const [filter, setFilter] = useState<MemoryFilter>("all");
	const [query, setQuery] = useState("");
	const [serverQuery, setServerQuery] = useState("");
	const [adding, setAdding] = useState(false);
	const addPanel = useId();
	const [newTopic, setNewTopic] = useState("");
	const [newValue, setNewValue] = useState("");

	const load = useCallback(async (q = "") => {
		const suffix: `?format=memory${string}` = q.trim()
			? `?format=memory&q=${encodeURIComponent(q.trim())}`
			: "?format=memory";
		const response = await requestKnowledge(suffix);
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
		load(serverQuery).catch((error: unknown) =>
			failed(error, "Could not load what the assistant remembers."),
		);
	}, [load, failed, serverQuery]);

	async function send(body: object, done: string) {
		setBusy(true);
		setNotice("");
		try {
			await requestKnowledge("", JSON.stringify(body));
			await load(serverQuery);
			setNotice(done);
			return true;
		} catch (error) {
			failed(
				error,
				error instanceof Response && error.status === 409
					? "This has changed since. Look at it again."
					: "Could not save this. Nothing may have changed.",
			);
			await load(serverQuery).catch(() => undefined);
			return false;
		} finally {
			setBusy(false);
		}
	}

	async function addPreference() {
		const slug = normalizePreferenceTopic(newTopic);
		if (!slug || !newValue.trim()) {
			setNotice(
				"Enter a topic (letters and dashes, e.g. scan-pace) and a preference.",
			);
			return;
		}
		const ok = await send(
			newPreferenceBody(slug, newValue),
			`Saved preference "${slug}".`,
		);
		if (ok) {
			setNewTopic("");
			setNewValue("");
			setAdding(false);
		}
	}

	const unconfirmedCount =
		items?.filter((item) => item.from === "assistant").length ?? 0;
	const visible = items
		? filterMemoryItems(items, filter, serverQuery ? "" : query)
		: undefined;
	const filterLabels: { id: MemoryFilter; label: string }[] = [
		{ id: "all", label: "All" },
		{ id: "preference", label: "Preferences" },
		{ id: "answer", label: "Answers" },
		{
			id: "unconfirmed",
			label: unconfirmedCount
				? `Needs review (${unconfirmedCount})`
				: "Needs review",
		},
	];

	return (
		<details className="hub-card">
			<summary className="min-h-11 cursor-pointer">
				What the assistant remembers
				{items && !serverQuery && ` · ${items.length}`}
				{unconfirmedCount > 0 && ` · ${unconfirmedCount} to confirm`}
			</summary>
			<div className="mt-2 space-y-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p className="text-sm text-(--ancharr-secondary)">
						Your answers and preferences, shared by all administrators. A
						preference never turns off a check or replaces your approval.
					</p>
					<Button
						type="button"
						variant="secondary"
						className="h-11 shrink-0"
						disabled={busy || !online}
						aria-expanded={adding}
						aria-controls={adding ? addPanel : undefined}
						onClick={() => setAdding((open) => !open)}
					>
						<Plus aria-hidden className="size-4" /> Add preference
					</Button>
				</div>
				{adding && (
					<div
						id={addPanel}
						className="space-y-3 rounded-xl border bg-background p-4"
					>
						<div className="space-y-1">
							<label
								htmlFor="memory-new-topic"
								className="block text-sm font-medium"
							>
								Topic
							</label>
							<Input
								id="memory-new-topic"
								className="h-11"
								placeholder="e.g. backup-window or scan-pace"
								value={newTopic}
								disabled={busy}
								onChange={(event) => setNewTopic(event.target.value)}
							/>
							{newTopic.trim() && (
								<p className="hub-caption">
									Saved key:{" "}
									<code>
										{normalizePreferenceTopic(newTopic) || "invalid topic"}
									</code>
								</p>
							)}
						</div>
						<div className="space-y-1">
							<label
								htmlFor="memory-new-value"
								className="block text-sm font-medium"
							>
								Preference
							</label>
							<textarea
								id="memory-new-value"
								className="min-h-20 w-full rounded-lg border bg-card p-3 text-sm"
								maxLength={2000}
								placeholder="Describe how Ancharr's assistants should handle this topic"
								value={newValue}
								disabled={busy}
								onChange={(event) => setNewValue(event.target.value)}
							/>
						</div>
						<div className="flex flex-wrap gap-2">
							<Button
								type="button"
								className="h-11"
								disabled={
									busy ||
									!normalizePreferenceTopic(newTopic) ||
									!newValue.trim()
								}
								onClick={() => void addPreference()}
							>
								Save preference
							</Button>
							<Button
								type="button"
								variant="outline"
								className="h-11"
								disabled={busy}
								onClick={() => {
									setAdding(false);
									setNewTopic("");
									setNewValue("");
								}}
							>
								Cancel
							</Button>
						</div>
					</div>
				)}
				<form
					className="flex flex-wrap gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						setServerQuery(query.trim());
					}}
				>
					<div className="relative min-w-52 flex-1">
						<Search
							aria-hidden
							className="absolute top-3 left-3 size-5 text-muted-foreground"
						/>
						<Input
							className="h-11 pl-10"
							type="search"
							aria-label="Search assistant memory"
							placeholder="Search memory (press Enter for full AKB search)"
							value={query}
							onChange={(event) => {
								const next = event.target.value;
								setQuery(next);
								if (!next.trim() && serverQuery) setServerQuery("");
							}}
						/>
					</div>
					<Button
						type="submit"
						variant="outline"
						className="h-11"
						disabled={busy}
					>
						Search
					</Button>
					{serverQuery && (
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							disabled={busy}
							onClick={() => {
								setQuery("");
								setServerQuery("");
							}}
						>
							Clear
						</Button>
					)}
				</form>
				<fieldset
					className="flex flex-wrap gap-2 border-0 p-0"
					aria-label="Filter memory items"
				>
					{filterLabels.map((option) => (
						<Button
							key={option.id}
							type="button"
							size="sm"
							variant={filter === option.id ? "default" : "outline"}
							aria-pressed={filter === option.id}
							onClick={() => setFilter(option.id)}
						>
							{option.label}
						</Button>
					))}
				</fieldset>
				<output className="block text-sm text-primary empty:hidden">
					{busy ? "Working…" : notice}
				</output>
				{visible?.length === 0 && (
					<p className="py-4 text-sm text-muted-foreground">
						{items?.length || serverQuery
							? "No matching memory items"
							: "Nothing yet"}
					</p>
				)}
				<ul className="divide-y">
					{visible?.map((item) => (
						<MemoryEntry
							key={item.citation}
							item={item}
							busy={busy}
							onSend={(body, done) => void send(body, done)}
						/>
					))}
				</ul>
			</div>
		</details>
	);
}
