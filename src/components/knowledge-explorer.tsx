import {
	Activity,
	AlertCircle,
	BookOpen,
	Download,
	FileText,
	Network,
	Search,
	Server,
	Upload,
} from "lucide-react";
import {
	type RefObject,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";

import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { driverLabels } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isMark, isUnconfirmed, unconfirmedLabel } from "#/lib/kb/unconfirmed";
import { readWorkspaceArchive } from "#/lib/kb/workspace-query";
import { useOnlineStatus } from "#/lib/offline-status";
import { AssistantMemory } from "./assistant-memory";
import { useCachedProviders } from "./connections";
import { Details, type Fields } from "./hub-panels";
import {
	boundSummary,
	canConfirmKnowledgeImport,
	importChangedNotice,
	importTooLargeNotice,
	type KnowledgeImportIssue,
	type KnowledgeImportRecord,
	type KnowledgeImportSummary,
	type KnowledgeImportUpdate,
	type KnowledgeIssueKind,
	MAX_IMPORT_BYTES,
	prepareConfirmedImport,
	requestKnowledge,
	reviewKnowledgeImport,
	stageKnowledgeImport,
} from "./knowledge-import-review";
import { KnowledgeNotices } from "./knowledge-notices";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { AddIcon, HeaderAction, PageHeader } from "./page-header";
import { ProxyQuestion } from "./proxy-question";

const kindLabels: Record<KnowledgeIssueKind, string> = {
	host: "Host",
	service: "Service",
	link: "Link",
	fact: "Fact",
	volume: "Volume",
	drive: "Drive",
};

async function parseArchiveResponse(
	response: Response,
): Promise<KnowledgeArchive> {
	return readWorkspaceArchive(await response.json());
}

function plural(count: number, singular: string, pluralWord = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralWord}`;
}

function formatList(parts: string[]): string {
	if (parts.length <= 1) return parts[0] ?? "";
	if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
	return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/** What a note can be. Every value must be one that kbRecordFactInputSchema accepts. */
export const noteCategories = {
	runbook: "Runbook",
	topology: "Topology",
	network: "Network",
	storage: "Storage",
	hardware: "Hardware",
	decision: "Decision",
} as const;

/** The fewest characters the server accepts in each field of a note. */
export const noteMinimum = { title: 3, summary: 5, content: 10 } as const;

const deletedNoteNotice =
	"Deleted. You can undo this until you dismiss this message or leave the page.";

/** Display private records only in the authenticated workspace. */
export function KnowledgeExplorer({
	archive,
	sample,
	canManage,
	onArchive,
	onUnauthorized,
}: {
	archive: KnowledgeArchive;
	sample: boolean;
	canManage: boolean;
	onArchive: (archive: KnowledgeArchive) => void;
	onUnauthorized: () => void;
}) {
	const [markdown, setMarkdown] = useState("");
	const online = useOnlineStatus();
	const [busyState, setBusy] = useState(false);
	const busy = busyState || (!sample && !online);
	const [notice, setNotice] = useState("");
	const [addingNote, setAddingNote] = useState(false);
	const notePanel = useId();
	const [noteTitle, setNoteTitle] = useState("");
	const [noteCategory, setNoteCategory] =
		useState<keyof typeof noteCategories>("runbook");
	const [noteSummary, setNoteSummary] = useState("");
	const [noteContent, setNoteContent] = useState("");
	const [noteTags, setNoteTags] = useState("");
	/** The run that brings back the note just deleted. */
	const [removed, setRemoved] = useState<{
		run: string;
		returnFocus?: () => void;
	}>();
	const undo = useRef<HTMLButtonElement>(null);
	const focusRequest = useRef<
		{ from: Element | null; returnFocus?: () => void } | undefined
	>(undefined);
	const [pending, setPending] = useState<{
		fileName: string;
		archive: KnowledgeArchive;
	} | null>(null);
	const [ackFor, setAckFor] = useState<{
		current: KnowledgeArchive;
		incoming: KnowledgeArchive;
	} | null>(null);
	const file = useRef<HTMLInputElement>(null);
	const reviewHeading = useRef<HTMLHeadingElement>(null);

	const review = useMemo(
		() => (pending ? reviewKnowledgeImport(archive, pending.archive) : null),
		[archive, pending],
	);
	const acknowledged = Boolean(
		pending &&
			ackFor?.current === archive &&
			ackFor?.incoming === pending.archive,
	);

	useEffect(() => {
		if (pending && !sample && canManage) reviewHeading.current?.focus();
	}, [pending, sample, canManage]);

	async function stageFile(selected: File) {
		if (busy || sample || !canManage) return;
		if (selected.size > MAX_IMPORT_BYTES) {
			setPending(null);
			setAckFor(null);
			setNotice("Choose a JSON export smaller than 4 MiB.");
			return;
		}
		setBusy(true);
		setNotice("");
		try {
			const rawText = await selected.text();
			const staged = await stageKnowledgeImport(
				archive,
				selected.name,
				rawText,
				selected.size,
			);
			if (!staged.ok) {
				setPending(null);
				setAckFor(null);
				setNotice(staged.error);
				return;
			}
			setPending({ fileName: staged.fileName, archive: staged.archive });
			setAckFor(null);
		} catch (error) {
			setPending(null);
			setAckFor(null);
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			setNotice("Could not read the selected file. No changes were written.");
		} finally {
			setBusy(false);
		}
	}

	function cancelImport() {
		setPending(null);
		setAckFor(null);
		setNotice("Import canceled. No changes were written.");
	}

	async function refreshPreview(fresh: KnowledgeArchive) {
		// A new archive object clears the acknowledgement, so the owner reviews again.
		onArchive(fresh);
		setAckFor(null);
		setNotice(importChangedNotice);
		reviewHeading.current?.focus();
	}

	async function confirmImport() {
		if (
			busy ||
			sample ||
			!canManage ||
			!pending ||
			!review ||
			!canConfirmKnowledgeImport(review, acknowledged)
		)
			return;
		setBusy(true);
		setNotice("");
		try {
			const current = await requestKnowledge("?format=export");
			const revision = current.headers.get("X-Ancharr-KB-Revision");
			const fresh = await parseArchiveResponse(current);
			const prepared = prepareConfirmedImport(
				archive,
				fresh,
				pending.archive,
				revision,
			);
			if (prepared.kind === "changed") return await refreshPreview(fresh);
			if (prepared.kind === "unverified") {
				setNotice(
					"Could not verify the latest revision. No changes were written.",
				);
				return;
			}
			if (prepared.kind === "too-large") {
				setNotice(importTooLargeNotice);
				return;
			}
			await requestKnowledge("", prepared.body);
			setMarkdown("");
			const response = await requestKnowledge("?format=export");
			onArchive(await parseArchiveResponse(response));
			setPending(null);
			setAckFor(null);
			setNotice("Import complete. The latest records are shown.");
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			if (error instanceof Response && error.status === 409) {
				setAckFor(null);
				try {
					const response = await requestKnowledge("?format=export");
					await refreshPreview(await parseArchiveResponse(response));
				} catch (refreshError) {
					if (refreshError instanceof Response && refreshError.status === 401) {
						onUnauthorized();
						return;
					}
					setNotice(importChangedNotice);
				}
				return;
			}
			setNotice(
				error instanceof Response && error.status === 413
					? importTooLargeNotice
					: "Import failed. Check the JSON file and server.",
			);
		} finally {
			setBusy(false);
		}
	}

	useEffect(() => {
		const request = focusRequest.current;
		if (busy || !request) return;
		focusRequest.current = undefined;
		// A disabled or removed button can leave focus on the document. Respect
		// anyone who has moved elsewhere while the server was responding.
		if (
			document.activeElement !== request.from &&
			document.activeElement !== document.body
		)
			return;
		if (removed) undo.current?.focus();
		else request.returnFocus?.();
	}, [busy, removed]);

	/** The owner confirms or deletes a note the assistant wrote, or brings back a deleted one. */
	async function decideNote(
		action: "confirm" | "remove" | "undo-remove",
		id: string,
		returnFocus?: () => void,
	) {
		focusRequest.current = { from: document.activeElement, returnFocus };
		setBusy(true);
		setNotice("");
		setRemoved(undefined);
		try {
			const bodies = {
				confirm: { action, slug: id },
				remove: { action, ref: `fact:${id}` },
				"undo-remove": { action, run: id },
			};
			const response = await requestKnowledge(
				"",
				JSON.stringify(bodies[action]),
			);
			if (action === "remove") {
				const { run } = (await response.json()) as { run?: string };
				if (run) setRemoved({ run, returnFocus });
			}
			onArchive(
				await parseArchiveResponse(await requestKnowledge("?format=export")),
			);
			setNotice(
				{
					confirm: "Confirmed. This note is now yours.",
					remove: deletedNoteNotice,
					"undo-remove": "The note is back.",
				}[action],
			);
		} catch (error) {
			if (error instanceof Response && error.status === 401)
				return onUnauthorized();
			setNotice("Could not change this note. Reload to see its current state.");
		} finally {
			setBusy(false);
		}
	}

	async function createNote() {
		if (busy || sample || !canManage) return;
		const title = noteTitle.trim();
		const summary = noteSummary.trim();
		const content = noteContent.trim();
		if (
			title.length < noteMinimum.title ||
			summary.length < noteMinimum.summary ||
			content.length < noteMinimum.content
		) {
			setNotice(
				`A note needs a title of at least ${noteMinimum.title} characters, a summary of at least ${noteMinimum.summary} and details of at least ${noteMinimum.content}.`,
			);
			return;
		}
		setBusy(true);
		setNotice("");
		try {
			const tags = noteTags
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean)
				.slice(0, 12);
			await requestKnowledge(
				"",
				JSON.stringify({
					title,
					category: noteCategory,
					summary,
					content,
					...(tags.length && { tags }),
				}),
			);
			onArchive(
				await parseArchiveResponse(await requestKnowledge("?format=export")),
			);
			setNoteTitle("");
			setNoteSummary("");
			setNoteContent("");
			setNoteTags("");
			setAddingNote(false);
			setNotice(`Saved note "${title}".`);
		} catch (error) {
			if (error instanceof Response && error.status === 401)
				return onUnauthorized();
			setNotice(
				"Could not save this note. Check the fields (avoid secrets or keys) and try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	async function run(action: "markdown" | "export") {
		setBusy(true);
		setNotice("");
		try {
			if (action === "markdown") {
				setMarkdown(await (await requestKnowledge("?format=markdown")).text());
				return;
			}
			const response = await requestKnowledge("?format=export");
			const link = document.createElement("a");
			link.href = URL.createObjectURL(await response.blob());
			link.download = "ancharr-kb.json";
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 1000);
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			setNotice(
				"Could not load the knowledge base. Check hub health and try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="space-y-5" aria-busy={busy}>
			<PageHeader
				title="Knowledge"
				subtitle={
					sample
						? "Sample inventory · Example records only"
						: "Your private network inventory, storage notes and runbooks."
				}
				actions={
					!sample &&
					canManage && (
						<HeaderAction
							disabled={busy}
							variant="default"
							aria-expanded={addingNote}
							aria-controls={addingNote ? notePanel : undefined}
							onClick={() => setAddingNote((open) => !open)}
							icon={<AddIcon of={FileText} />}
							label="Add note"
						/>
					)
				}
			/>
			<output className="block text-sm text-primary empty:hidden">
				{busy ? "Working…" : notice}
			</output>
			{removed && (
				<div className="flex flex-wrap gap-2">
					<Button
						ref={undo}
						className="h-11"
						variant="outline"
						disabled={busy}
						onClick={() =>
							void decideNote("undo-remove", removed.run, removed.returnFocus)
						}
					>
						Undo delete
					</Button>
					<Button
						className="h-11"
						variant="ghost"
						disabled={busy}
						aria-label="Dismiss the deleted-note message"
						onClick={() => {
							if (notice === deletedNoteNotice) setNotice("");
							setRemoved(undefined);
							removed.returnFocus?.();
						}}
					>
						Dismiss
					</Button>
				</div>
			)}
			{!sample && (
				<OfflineReadOnlyNotice message="Adding, importing, editing, or removing knowledge notes is disabled while offline." />
			)}
			{!sample && canManage && (
				<div className="flex flex-wrap gap-2">
					<Button
						className="h-11"
						disabled={busy}
						variant="secondary"
						aria-pressed={!!markdown}
						onClick={() => (markdown ? setMarkdown("") : void run("markdown"))}
					>
						<FileText aria-hidden /> {markdown ? "Inventory" : "Markdown"}
					</Button>
					<Button
						className="h-11"
						disabled={busy}
						variant="secondary"
						onClick={() => void run("export")}
					>
						<Download aria-hidden /> Export
					</Button>
					<Button
						className="h-11"
						disabled={busy}
						variant="secondary"
						aria-describedby="kb-import-help"
						onClick={() => file.current?.click()}
					>
						<Upload aria-hidden /> Import
					</Button>
					<p id="kb-import-help" className="hub-caption w-full">
						Your hub checks the selected file for a preview. You decide whether
						to import it.
					</p>
					<input
						type="file"
						disabled={busy}
						hidden
						ref={file}
						aria-label="Choose knowledge archive JSON"
						accept="application/json,.json"
						onChange={(event) => {
							const selected = event.target.files?.[0];
							event.target.value = "";
							if (selected) void stageFile(selected);
						}}
					/>
				</div>
			)}
			{!sample && canManage && addingNote && (
				<section
					id={notePanel}
					aria-labelledby="kb-add-note-heading"
					className="hub-card space-y-3"
				>
					<h2 id="kb-add-note-heading" className="hub-heading">
						Add knowledge note or runbook
					</h2>
					<div className="grid gap-3 @min-[600px]:grid-cols-2">
						<div className="space-y-1">
							<label
								htmlFor="kb-note-title"
								className="block text-sm font-medium"
							>
								Title
							</label>
							<Input
								id="kb-note-title"
								className="h-11"
								placeholder="e.g. NAS UPS shutdown sequence"
								value={noteTitle}
								disabled={busy}
								onChange={(event) => setNoteTitle(event.target.value)}
							/>
						</div>
						<div className="space-y-1">
							<label
								htmlFor="kb-note-category"
								className="block text-sm font-medium"
							>
								Category
							</label>
							<select
								id="kb-note-category"
								className="h-11 w-full rounded-lg border bg-background px-3 text-sm"
								value={noteCategory}
								disabled={busy}
								onChange={(event) =>
									setNoteCategory(event.target.value as typeof noteCategory)
								}
							>
								{Object.entries(noteCategories).map(([value, label]) => (
									<option key={value} value={value}>
										{label}
									</option>
								))}
							</select>
						</div>
					</div>
					<div className="space-y-1">
						<label
							htmlFor="kb-note-summary"
							className="block text-sm font-medium"
						>
							Summary
						</label>
						<Input
							id="kb-note-summary"
							className="h-11"
							placeholder="One-line summary indexed by AKB search"
							value={noteSummary}
							disabled={busy}
							onChange={(event) => setNoteSummary(event.target.value)}
						/>
					</div>
					<div className="space-y-1">
						<label
							htmlFor="kb-note-content"
							className="block text-sm font-medium"
						>
							Details
						</label>
						<textarea
							id="kb-note-content"
							className="min-h-28 w-full rounded-lg border bg-background p-3 text-sm"
							placeholder="Steps, topology notes, or decisions (never store passwords or API keys)"
							value={noteContent}
							disabled={busy}
							onChange={(event) => setNoteContent(event.target.value)}
						/>
					</div>
					<div className="space-y-1">
						<label htmlFor="kb-note-tags" className="block text-sm font-medium">
							Tags (optional, comma-separated)
						</label>
						<Input
							id="kb-note-tags"
							className="h-11"
							placeholder="e.g. nas, power, recovery"
							value={noteTags}
							disabled={busy}
							onChange={(event) => setNoteTags(event.target.value)}
						/>
					</div>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							className="h-11"
							disabled={
								busy ||
								!noteTitle.trim() ||
								!noteSummary.trim() ||
								!noteContent.trim()
							}
							onClick={() => void createNote()}
						>
							Save note
						</Button>
						<Button
							type="button"
							variant="outline"
							className="h-11"
							disabled={busy}
							onClick={() => setAddingNote(false)}
						>
							Cancel
						</Button>
					</div>
				</section>
			)}
			{!sample && canManage && <ProxyQuestion />}
			{!sample && canManage && (
				<KnowledgeNotices
					busy={busy}
					onReview={(selected) => void stageFile(selected)}
					onUnauthorized={onUnauthorized}
				/>
			)}
			{!sample && canManage && (
				<AssistantMemory onUnauthorized={onUnauthorized} />
			)}
			{!sample && canManage && pending && review && (
				<KnowledgeImportReview
					fileName={pending.fileName}
					review={review}
					acknowledged={acknowledged}
					busy={busy}
					headingRef={reviewHeading}
					onAcknowledge={(checked) =>
						setAckFor(
							checked ? { current: archive, incoming: pending.archive } : null,
						)
					}
					onConfirm={() => void confirmImport()}
					onCancel={cancelImport}
				/>
			)}
			{markdown ? (
				<pre className="rounded-2xl border bg-card p-5 text-sm whitespace-pre-wrap wrap-anywhere">
					{markdown}
				</pre>
			) : (
				<Inventory
					archive={archive}
					busy={busy}
					onNote={!sample && canManage ? decideNote : undefined}
				/>
			)}
			{!sample && <LiveReadings />}
		</section>
	);
}

/** Accessible pre-write review of knowledge archive differences, conflicts, and duplicates. */
export function KnowledgeImportReview({
	fileName,
	review,
	acknowledged,
	busy,
	headingRef,
	onAcknowledge,
	onConfirm,
	onCancel,
}: {
	fileName: string;
	review: KnowledgeImportSummary;
	acknowledged: boolean;
	busy: boolean;
	headingRef?: RefObject<HTMLHeadingElement | null>;
	onAcknowledge: (checked: boolean) => void;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const blockingIssues: KnowledgeImportIssue[] = [
		...review.conflicts,
		...review.duplicates.filter((item) => item.blocking),
	];
	const warningDuplicates = review.duplicates.filter((item) => !item.blocking);
	const blocked = blockingIssues.length > 0;
	const canConfirm = canConfirmKnowledgeImport(review, acknowledged);

	const networkSummary =
		review.network.changes.length > 0
			? `${plural(review.network.changes.length, "field")} changed${
					review.network.preservedFields.length
						? ` · ${review.network.preservedFields.length} preserved`
						: ""
				}`
			: review.network.preservedFields.length > 0
				? `None · ${review.network.preservedFields.length} preserved`
				: "None";

	const duplicateSummary =
		review.blockingDuplicateCount > 0 || review.warningDuplicateCount > 0
			? [
					review.blockingDuplicateCount > 0 &&
						`${review.blockingDuplicateCount} blocking`,
					review.warningDuplicateCount > 0 &&
						`${plural(review.warningDuplicateCount, "warning")}`,
				]
					.filter(Boolean)
					.join(" · ")
			: "None";

	const summaryFields: Fields = [
		["File", fileName],
		["Network changes", networkSummary],
		["Additions", plural(review.additions.length, "record")],
		["Updates", plural(review.updates.length, "matched record")],
		["Unchanged", plural(review.unchanged.length, "record")],
		["Preserved", plural(review.preserved.length, "existing record")],
		["Duplicates", duplicateSummary],
		["Conflicts", plural(review.conflicts.length, "blocking issue")],
	];

	const boundedBlocking = boundSummary(blockingIssues);
	const boundedWarnings = boundSummary(warningDuplicates);
	const boundedNetwork = boundSummary(review.network.changes);
	const hasRecordGroups =
		review.updates.length > 0 ||
		review.additions.length > 0 ||
		review.unchanged.length > 0 ||
		review.preserved.length > 0;
	const protectedParts = [
		review.network.changes.length > 0 && "network field differences",
		review.updates.length > 0 && "matched record updates",
		review.warningDuplicateCount > 0 && "possible duplicate warnings",
	].filter((part): part is string => Boolean(part));

	return (
		<section
			id="kb-import-review"
			aria-labelledby="kb-import-review-heading"
			className="hub-card space-y-4"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2
					id="kb-import-review-heading"
					ref={headingRef}
					tabIndex={-1}
					className="hub-heading flex items-center gap-2 outline-none"
				>
					<Upload aria-hidden className="size-5 text-primary" /> Review
					knowledge import
				</h2>
				<span
					className={
						blocked || review.requiresAcknowledgement
							? "hub-status warn"
							: "hub-status"
					}
				>
					{blocked
						? "Blocked · Not imported"
						: !review.hasChanges
							? "No changes · Not imported"
							: "Preview · Not imported"}
				</span>
			</div>
			<p className="hub-caption">
				Nothing has been written. Unlisted records and omitted fields stay
				preserved on merge.
			</p>
			<Details fields={summaryFields} />

			{blocked && (
				<div
					role="alert"
					className="space-y-2 rounded-xl border border-(--ancharr-warning)/45 bg-background p-3.5 text-sm"
				>
					<p className="flex items-start gap-2 font-medium text-(--ancharr-warning)">
						<AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
						Import blocked. Resolve conflicts and duplicate IDs in the file
						before importing.
					</p>
					<ul className="space-y-1.5 text-(--ancharr-secondary)">
						{boundedBlocking.items.map((issue, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: duplicate IDs intentionally collide
							<li key={`${issue.kind}:${issue.id}:${index}`}>
								<strong className="text-foreground">
									{kindLabels[issue.kind]} · {issue.label}
								</strong>{" "}
								— {issue.reason}
							</li>
						))}
					</ul>
					{boundedBlocking.omitted > 0 && (
						<p className="hub-caption">
							+{boundedBlocking.omitted} more blocking{" "}
							{boundedBlocking.omitted === 1 ? "issue" : "issues"}
						</p>
					)}
				</div>
			)}

			{review.network.changes.length > 0 && (
				<section
					aria-labelledby="kb-import-network-heading"
					className="space-y-2 rounded-xl border bg-background p-3.5 text-sm"
				>
					<h3 id="kb-import-network-heading" className="font-semibold">
						Network field changes ({review.network.changes.length})
					</h3>
					<ul className="space-y-1.5 text-(--ancharr-secondary)">
						{boundedNetwork.items.map((change) => (
							<li key={change.field}>
								<strong className="text-foreground">{change.label}:</strong>{" "}
								{change.before} → {change.after}
							</li>
						))}
					</ul>
					{boundedNetwork.omitted > 0 && (
						<p className="hub-caption">
							+{boundedNetwork.omitted} more network{" "}
							{boundedNetwork.omitted === 1 ? "change" : "changes"}
						</p>
					)}
					{review.network.preservedFields.length > 0 && (
						<p className="hub-caption">
							Preserved network fields:{" "}
							{review.network.preservedFields.join(", ")}
						</p>
					)}
				</section>
			)}

			{warningDuplicates.length > 0 && (
				<section
					aria-labelledby="kb-import-duplicates-heading"
					className="space-y-2 rounded-xl border border-(--ancharr-warning)/45 bg-background p-3.5 text-sm"
				>
					<h3
						id="kb-import-duplicates-heading"
						className="flex items-start gap-2 font-medium text-(--ancharr-warning)"
					>
						<AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
						Possible duplicate records ({warningDuplicates.length})
					</h3>
					<ul className="space-y-1.5 text-(--ancharr-secondary)">
						{boundedWarnings.items.map((issue, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: warning list order is deterministic
							<li key={`${issue.kind}:${issue.id}:${index}`}>
								<strong className="text-foreground">
									{kindLabels[issue.kind]} · {issue.label} ({issue.id})
								</strong>{" "}
								— {issue.reason}
							</li>
						))}
					</ul>
					{boundedWarnings.omitted > 0 && (
						<p className="hub-caption">
							+{boundedWarnings.omitted} more duplicate{" "}
							{boundedWarnings.omitted === 1 ? "warning" : "warnings"}
						</p>
					)}
				</section>
			)}

			{hasRecordGroups && (
				<div className="divide-y rounded-xl border bg-background px-4">
					<ReviewUpdateGroup items={review.updates} />
					<ReviewRecordGroup
						title="Additions"
						items={review.additions}
						defaultOpen={review.updates.length === 0}
					/>
					<ReviewRecordGroup
						title="Unchanged records"
						items={review.unchanged}
					/>
					<ReviewRecordGroup
						title="Preserved existing records"
						items={review.preserved}
					/>
				</div>
			)}

			{!blocked && !review.hasChanges && (
				<output className="block text-sm text-(--ancharr-secondary)">
					No differences detected. Every record in this file already matches the
					current knowledge base.
				</output>
			)}

			{review.requiresAcknowledgement && (
				<label
					htmlFor="kb-import-ack"
					className="flex min-h-11 cursor-pointer items-start gap-3 text-sm"
				>
					<input
						id="kb-import-ack"
						type="checkbox"
						className="mt-1 size-4 shrink-0 accent-primary"
						checked={acknowledged}
						disabled={busy}
						onChange={(event) => onAcknowledge(event.target.checked)}
					/>
					<span>
						I reviewed the {formatList(protectedParts)} above and want to merge
						this archive into the knowledge base.
					</span>
				</label>
			)}

			<div className="flex flex-wrap gap-2 pt-1">
				{review.canImport && (
					<Button
						id="kb-import-confirm"
						type="button"
						className="h-11"
						disabled={busy || !canConfirm}
						onClick={onConfirm}
					>
						Confirm import
					</Button>
				)}
				<Button
					id="kb-import-cancel"
					type="button"
					variant="secondary"
					className="h-11"
					disabled={busy}
					onClick={onCancel}
				>
					Cancel import
				</Button>
			</div>
		</section>
	);
}

function ReviewUpdateGroup({ items }: { items: KnowledgeImportUpdate[] }) {
	if (!items.length) return null;
	const bounded = boundSummary(items);
	return (
		<details open className="text-sm">
			<summary className="min-h-11 cursor-pointer py-3 font-medium marker:text-primary hover:text-primary">
				Matched record updates ({items.length})
			</summary>
			<ul className="space-y-1.5 pb-3 text-(--ancharr-secondary)">
				{bounded.items.map((item) => (
					<li key={`${item.kind}:${item.id}`}>
						<strong className="text-foreground">
							{kindLabels[item.kind]} · {item.label} ({item.id})
						</strong>{" "}
						— updates {item.fields.join(", ")}
					</li>
				))}
				{bounded.omitted > 0 && (
					<li className="hub-caption">
						+{bounded.omitted} more matched updates
					</li>
				)}
			</ul>
		</details>
	);
}

function ReviewRecordGroup({
	title,
	items,
	defaultOpen = false,
}: {
	title: string;
	items: KnowledgeImportRecord[];
	defaultOpen?: boolean;
}) {
	if (!items.length) return null;
	const bounded = boundSummary(items);
	return (
		<details open={defaultOpen} className="text-sm">
			<summary className="min-h-11 cursor-pointer py-3 font-medium marker:text-primary hover:text-primary">
				{title} ({items.length})
			</summary>
			<ul className="space-y-1.5 pb-3 text-(--ancharr-secondary)">
				{bounded.items.map((item) => (
					<li key={`${item.kind}:${item.id}`}>
						<strong className="text-foreground">
							{kindLabels[item.kind]} · {item.label} ({item.id})
						</strong>
						{item.detail ? ` · ${item.detail}` : ""}
					</li>
				))}
				{bounded.omitted > 0 && (
					<li className="hub-caption">+{bounded.omitted} more records</li>
				)}
			</ul>
		</details>
	);
}

/** Latest saved provider readings: read-only, never written into inventory or facts. */
function LiveReadings() {
	const providers = useCachedProviders();
	if (!providers?.length) return null;
	return (
		<section className="divide-y rounded-2xl border bg-card px-5 wrap-anywhere">
			<h2 className="flex items-center gap-2 py-4 font-semibold">
				<Activity aria-hidden className="size-5 text-primary" /> Live provider
				readings
				<span className="ml-auto text-sm font-normal text-muted-foreground">
					{providers.length}
				</span>
			</h2>
			<p className="py-3 text-sm text-muted-foreground">
				Results of the latest checks. A short summary of storage, playback and
				smart home status is also kept in the knowledge base. Your devices,
				services and facts are not changed.
			</p>
			{providers.map(({ id, name, driver, reading, schedule }) => (
				<div key={id} className="space-y-1 py-3.5 text-sm">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<strong>{name}</strong>
						<span className={reading?.ok ? "hub-status" : "hub-status warn"}>
							{reading
								? reading.ok
									? "Last check succeeded"
									: "Last check failed"
								: "Not checked"}
						</span>
					</div>
					<p className="text-(--ancharr-secondary)">
						{[
							driverLabels[driver],
							reading?.detail,
							reading &&
								(reading.trigger === "scheduled"
									? "Automatic check"
									: "Manual check"),
							schedule ? "Automatic checks on" : "Automatic checks off",
						]
							.filter(Boolean)
							.join(" · ")}
					</p>
					{reading && (
						<time
							className="block text-xs text-muted-foreground"
							dateTime={reading.checkedAt}
						>
							Checked {new Date(reading.checkedAt).toLocaleString()}
						</time>
					)}
				</div>
			))}
		</section>
	);
}

const inventoryPageSize = 100;
const inventoryCount = new Intl.NumberFormat("en-US");

/** Index nested hardware and probe values such as memory size and port, excluding keys and flags. */
function textValues(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (!value || typeof value !== "object") return "";
	return Object.values(value).map(textValues).filter(Boolean).join(" ");
}

/** Keep the original summary for Confirm or a failed Delete. A deleted row
 * disconnects, so Undo and Dismiss use a surviving neighbor or search. */
export function noteReturnFocus<
	T extends Pick<HTMLElement, "focus" | "isConnected">,
>(rows: ArrayLike<T>, index: number, search: RefObject<T | null>) {
	const summaries = [rows[index], rows[index + 1], rows[index - 1]];
	return () =>
		(summaries.find((row) => row?.isConnected) ?? search.current)?.focus();
}

/** Index the entire archive once. The page limit applies only after filtering. */
export function inventorySearch({ inventory, facts }: KnowledgeArchive) {
	const links = new Map<string, NonNullable<typeof inventory.links>>();
	for (const link of inventory.links ?? []) {
		for (const id of new Set([link.from, link.to])) {
			const attached = links.get(id);
			if (attached) attached.push(link);
			else links.set(id, [link]);
		}
	}

	const index = [
		{
			name: "Hosts",
			icon: Server,
			items: (inventory.hosts ?? []).map((host) => ({
				id: host.id,
				label: host.name,
				note: undefined,
				extra: [
					host.mac,
					host.url,
					host.ssh,
					textValues(host.hardware),
					textValues(host.probe),
					...(links.get(host.id) ?? []).map((link) => link.type),
					...(host.volumes ?? []).map((volume) => volume.filesystem),
					...(host.drives ?? []).map((drive) => drive.dev),
				],
				meta: [host.ip, host.status].filter(Boolean).join(" · "),
				details: [
					host.role,
					host.os,
					host.statusNote,
					host.aliasIps?.join(" · "),
					...(links.get(host.id) ?? []).map(
						(link) => `${link.from} → ${link.to} · ${link.label}`,
					),
					...(host.volumes ?? []).map((v) =>
						[v.name, v.raid, v.capacity, v.state, v.note]
							.filter(Boolean)
							.join(" · "),
					),
					...(host.drives ?? []).map((d) =>
						[d.bay, d.model, d.serial, d.size, d.pool, d.status]
							.filter(Boolean)
							.join(" · "),
					),
				],
			})),
		},
		{
			name: "Services",
			icon: Network,
			items: (inventory.services ?? []).map((service) => ({
				id: service.id,
				label: service.name,
				note: undefined,
				extra: [textValues(service.probe)],
				meta: service.domain ?? `${service.ip}:${service.port}`,
				details: [
					service.category,
					`${service.ip}:${service.port}`,
					service.url,
					service.host,
					service.container,
					service.desc,
				],
			})),
		},
		{
			name: "Facts and runbooks",
			icon: BookOpen,
			items: facts.map((fact) => ({
				id: fact.slug,
				label: fact.title,
				extra: [fact.hostId, fact.serviceId, fact.source, fact.confidence],
				meta: isUnconfirmed(fact)
					? `${fact.category} · ${unconfirmedLabel(fact)}`
					: fact.category,
				note: isUnconfirmed(fact) ? fact.slug : undefined,
				details: [
					fact.summary,
					fact.content,
					fact.tags?.filter((tag) => !isMark(tag)).join(" · "),
				],
			})),
		},
	].map(({ items, ...group }) => ({
		...group,
		items: items.map(({ extra, details, ...item }) => ({
			...item,
			text: [item.id, item.label, item.meta, ...details, ...extra]
				.join(" ")
				.toLowerCase(),
			details: details.filter(Boolean).join("\n"),
		})),
	}));

	return (query: string, limit = inventoryPageSize) => {
		const term = query.trim().toLowerCase();
		let total = 0;
		const groups = index.map(({ items, ...group }) => {
			const matches = term
				? items.filter((item) => item.text.includes(term))
				: items;
			const start = total;
			total += matches.length;
			return {
				...group,
				start,
				count: matches.length,
				items: matches.slice(0, Math.max(0, limit - start)),
			};
		});
		return { groups, total, shown: Math.min(limit, total) };
	};
}

export function Inventory({
	archive,
	busy = false,
	onNote,
}: {
	archive: KnowledgeArchive;
	busy?: boolean;
	/** Missing for members and in the sample. */
	onNote?: (
		action: "confirm" | "remove",
		slug: string,
		returnFocus?: () => void,
	) => void;
}) {
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(inventoryPageSize);
	const countId = useId();
	const firstAdded = useRef<HTMLElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	function returnToRow(index: number) {
		const rows =
			list.current?.querySelectorAll<HTMLElement>("details > summary");
		return noteReturnFocus(rows ?? [], index, searchInput);
	}
	const search = useMemo(() => inventorySearch(archive), [archive]);
	const { groups, total, shown } = search(query, limit);
	const { domain, network } = archive.inventory;

	// Keep a keyboard reader at the first new row even when the button disappears.
	useEffect(() => {
		if (limit > inventoryPageSize) firstAdded.current?.focus();
	}, [limit]);

	return (
		<div ref={list} className="space-y-4">
			<p className="text-sm text-(--ancharr-secondary) wrap-anywhere">
				{[
					domain,
					network?.subnet,
					network?.dns?.provider,
					network?.dns?.primary,
				]
					.filter(Boolean)
					.join(" · ")}
			</p>
			<div className="relative">
				<Search
					aria-hidden
					className="absolute top-3 left-3 size-5 text-muted-foreground"
				/>
				<Input
					className="h-11 pl-10"
					type="search"
					ref={searchInput}
					aria-label="Search inventory"
					placeholder="Search hosts, services and facts"
					value={query}
					aria-describedby={countId}
					onChange={(event) => {
						setQuery(event.target.value);
						setLimit(inventoryPageSize);
					}}
				/>
			</div>
			<output
				id={countId}
				aria-live="polite"
				className={
					total > inventoryPageSize || query.trim()
						? "hub-caption block"
						: "sr-only"
				}
			>
				{query.trim() && !total
					? "No inventory records match your search."
					: `Showing ${inventoryCount.format(shown)} of ${inventoryCount.format(total)}`}
			</output>
			{groups.map(({ name, icon: Icon, items, count, start }) => {
				if (!count && query.trim()) return null;
				return (
					<section
						key={name}
						className="divide-y rounded-2xl border bg-card px-5 wrap-anywhere"
					>
						<h2 className="flex items-center gap-2 py-4 font-semibold">
							<Icon aria-hidden className="size-5 text-primary" /> {name}
							<span className="ml-auto text-sm font-normal text-muted-foreground">
								{inventoryCount.format(count)}
							</span>
						</h2>
						{items.map((item, index) => (
							<details key={item.id} className="text-sm">
								<summary
									ref={
										start + index === limit - inventoryPageSize
											? firstAdded
											: undefined
									}
									className="cursor-pointer py-3.5 marker:text-primary hover:text-primary focus-visible:outline-2"
								>
									{item.label}
									<span className="ml-3 text-(--ancharr-secondary)">
										{item.meta}
									</span>
								</summary>
								<p className="pb-4 leading-6 whitespace-pre-line text-(--ancharr-secondary)">
									{item.details}
								</p>
								{item.note !== undefined && onNote && (
									<div className="flex flex-wrap gap-2 pb-4">
										<Button
											className="h-11"
											disabled={busy}
											aria-label={`Confirm ${item.label}`}
											onClick={() =>
												onNote("confirm", item.id, returnToRow(start + index))
											}
										>
											Confirm
										</Button>
										<Button
											className="h-11"
											variant="outline"
											disabled={busy}
											aria-label={`Delete ${item.label}`}
											onClick={() =>
												onNote("remove", item.id, returnToRow(start + index))
											}
										>
											Delete
										</Button>
									</div>
								)}
							</details>
						))}
						{!items.length && (
							<p className="py-4 text-sm text-muted-foreground">
								{count
									? `${inventoryCount.format(count)} not shown yet`
									: "No records yet"}
							</p>
						)}
					</section>
				);
			})}
			{shown < total && (
				<Button
					type="button"
					variant="outline"
					className="h-11 w-full"
					aria-describedby={countId}
					onClick={() => setLimit((current) => current + inventoryPageSize)}
				>
					Show more
				</Button>
			)}
		</div>
	);
}
