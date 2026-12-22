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
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { driverLabels } from "#/lib/adapters/providers";
import { type KnowledgeArchive, parseKnowledgeArchive } from "#/lib/kb/archive";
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
	reviewKnowledgeImport,
	stageKnowledgeImport,
} from "./knowledge-import-review";

const kindLabels: Record<KnowledgeIssueKind, string> = {
	host: "Host",
	service: "Service",
	link: "Link",
	fact: "Fact",
	volume: "Volume",
	drive: "Drive",
};

function plural(count: number, singular: string, pluralWord = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralWord}`;
}

function formatList(parts: string[]): string {
	if (parts.length <= 1) return parts[0] ?? "";
	if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
	return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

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
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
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

	async function request(format: string, body?: string) {
		const response = await fetch(`/api/kb${format}`, {
			method: body ? "POST" : "GET",
			credentials: "same-origin",
			headers: body ? { "Content-Type": "application/json" } : undefined,
			body,
			redirect: "error",
			cache: "no-store",
		});
		if (!response.ok) throw response;
		return response;
	}

	async function stageFile(selected: File) {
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
			const staged = stageKnowledgeImport(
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
		} catch {
			setPending(null);
			setAckFor(null);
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
		if (!pending || !review || !canConfirmKnowledgeImport(review, acknowledged))
			return;
		setBusy(true);
		setNotice("");
		try {
			const current = await request("?format=export");
			const revision =
				current.headers.get("X-Ancharr-KB-Revision") ?? undefined;
			const fresh = parseKnowledgeArchive(await current.json());
			const prepared = prepareConfirmedImport(
				archive,
				fresh,
				pending.archive,
				revision,
			);
			if (prepared.kind === "changed") return await refreshPreview(fresh);
			if (prepared.kind === "too-large") {
				setNotice(importTooLargeNotice);
				return;
			}
			await request("", prepared.body);
			setMarkdown("");
			const response = await request("?format=export");
			onArchive(parseKnowledgeArchive(await response.json()));
			setPending(null);
			setAckFor(null);
			setNotice("Import complete. The latest records are shown.");
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			if (error instanceof Response && error.status === 409) {
				try {
					const response = await request("?format=export");
					await refreshPreview(parseKnowledgeArchive(await response.json()));
				} catch {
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

	async function run(action: "markdown" | "export") {
		setBusy(true);
		setNotice("");
		try {
			if (action === "markdown") {
				setMarkdown(await (await request("?format=markdown")).text());
				return;
			}
			const response = await request("?format=export");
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
			<h1 className="hub-title">Knowledge base</h1>
			<p className="text-sm text-(--ancharr-secondary)">
				{sample
					? "Sample inventory · Example records only"
					: "Your private network inventory, storage notes and runbooks."}
			</p>
			<output className="block text-sm text-primary empty:hidden">
				{busy ? "Working…" : notice}
			</output>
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
						onClick={() => file.current?.click()}
					>
						<Upload aria-hidden /> Import
					</Button>
					<input
						type="file"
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
				<Inventory archive={archive} />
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
				Read-only results of the latest saved checks. They are not added to
				hosts, services or facts.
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

function Inventory({
	archive: { inventory, facts },
}: {
	archive: KnowledgeArchive;
}) {
	const [query, setQuery] = useState("");
	const term = query.trim().toLowerCase();
	const { domain, network } = inventory;
	const groups = [
		{
			name: "Hosts",
			icon: Server,
			items: (inventory.hosts ?? []).map((host) => ({
				id: host.id,
				label: host.name,
				meta: [host.ip, host.status].filter(Boolean).join(" · "),
				details: [
					host.role,
					host.os,
					host.statusNote,
					host.aliasIps?.join(" · "),
					...(inventory.links ?? [])
						.filter((link) => link.from === host.id || link.to === host.id)
						.map((link) => `${link.from} → ${link.to} · ${link.label}`),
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
				meta: fact.category,
				details: [fact.summary, fact.content, fact.tags?.join(" · ")],
			})),
		},
	];
	return (
		<div className="space-y-4">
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
					aria-label="Search inventory"
					placeholder="Search hosts, services and facts"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
				/>
			</div>
			{groups.map(({ name, icon: Icon, items }) => {
				const matches = items.filter((item) =>
					[item.id, item.label, item.meta, ...item.details]
						.join(" ")
						.toLowerCase()
						.includes(term),
				);
				return (
					<section
						key={name}
						className="divide-y rounded-2xl border bg-card px-5 wrap-anywhere"
					>
						<h2 className="flex items-center gap-2 py-4 font-semibold">
							<Icon aria-hidden className="size-5 text-primary" /> {name}
							<span className="ml-auto text-sm font-normal text-muted-foreground">
								{matches.length}
							</span>
						</h2>
						{matches.map((item) => (
							<details key={item.id} className="text-sm">
								<summary className="cursor-pointer py-3.5 marker:text-primary hover:text-primary focus-visible:outline-2">
									{item.label}
									<span className="ml-3 text-(--ancharr-secondary)">
										{item.meta}
									</span>
								</summary>
								<p className="pb-4 leading-6 whitespace-pre-line text-(--ancharr-secondary)">
									{item.details.filter(Boolean).join("\n")}
								</p>
							</details>
						))}
						{!matches.length && (
							<p className="py-4 text-sm text-muted-foreground">
								{query ? "No matches" : "No records yet"}
							</p>
						)}
					</section>
				);
			})}
		</div>
	);
}
