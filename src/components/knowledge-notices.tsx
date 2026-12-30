import { BookOpen } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useState } from "react";
import type { Notice, NoticeKind } from "#/lib/kb/akb/notices.server";
import { assertOnlineForWrite } from "#/lib/offline-status";
import { sessionFetch } from "#/lib/owner-request";
import { Button } from "./ui/button";

const moment = (at = "") =>
	new Date(at).toLocaleString(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	});

const texts: Record<
	NoticeKind,
	(count: number, detail: readonly string[]) => [string, string]
> = {
	"earlier-backup": (_, [file, known]) => [
		"The knowledge base is from an earlier backup",
		`Changes made after ${moment(file)} are missing. Ancharr had saved changes up to ${moment(known)}. To get them back, stop Ancharr and restore akb-primary.db and ancharr.db from the same backup, before you change anything else here.`,
	],
	imported: (count, detail) => [
		"Your knowledge from 0.3 was imported",
		`${count === 1 ? "1 record was" : `${count} records were`} imported and checked.${detail.length ? "" : " Nothing was left out."} Your knowledge is now in the new knowledge base (AKB), with history and undo.`,
	],
	"not-imported": (count) => [
		count === 1
			? "1 record could not be imported"
			: `${count} records could not be imported`,
		"Download the file to see them in full, then add them again with the right details.",
	],
	"imported-partly": (count) => [
		count === 1
			? "1 record was imported without a damaged detail"
			: `${count} records were imported without a damaged detail`,
		`Everything else about ${count === 1 ? "it" : "them"} was imported. Download the file to see the original text of what was left out.`,
	],
	"older-release": (count) => [
		count === 1
			? "An older version of Ancharr changed 1 record"
			: `An older version of Ancharr changed ${count} records`,
		"It ran after your knowledge was imported, so its changes were kept apart. Review them here and decide whether to import them.",
	],
	"network-share": () => [
		"The data folder is on a network share",
		"Ancharr's databases need file locks that network shares such as NFS and SMB do not keep reliably. Stop Ancharr and move the data folder to a local disk.",
	],
	"fuse-folder": () => [
		"The data folder is on a combined folder",
		"This works on most systems, but a direct path is safer for databases. On Unraid, use a path on the cache or on one disk, such as /mnt/cache/appdata, instead of /mnt/user.",
	],
	"set-aside": () => [
		"An unused knowledge file was kept",
		"It did not match this database, so Ancharr moved it into the data folder's backups and did not use it.",
	],
};

async function request(query: string, body?: unknown) {
	if (body !== undefined) assertOnlineForWrite();
	const response = await sessionFetch(`/api/kb${query}`, {
		method: body ? "POST" : "GET",
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		headers: body ? { "Content-Type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	if (!response.ok) throw response;
	return response;
}

const shown = 5;

export function KnowledgeNoticeCard({
	notice,
	busy,
	onReview,
	onDismiss,
}: {
	notice: Notice;
	busy: boolean;
	onReview: () => void;
	onDismiss: () => void;
}): ReactElement {
	const [title, text] = texts[notice.kind](notice.count, notice.detail);
	const backup = notice.backup ?? notice.emptyImportBackup;
	const skipped =
		notice.kind === "not-imported" || notice.kind === "imported-partly";
	// These lines each name one record. The others are complete, and count what they leave out.
	const lines =
		notice.kind === "older-release"
			? notice.detail.slice(0, shown)
			: notice.kind === "earlier-backup"
				? []
				: notice.detail;
	const more =
		notice.kind === "older-release" ? notice.count - lines.length : 0;
	return (
		<section className="hub-card max-w-2xl space-y-3">
			<h2 className="hub-heading">{title}</h2>
			{(skipped || notice.kind === "imported") && (
				<p className="text-sm wrap-anywhere">
					{notice.emptyImportBackup &&
						"No records from this import were added. "}
					{backup ? (
						<>
							The full backup is in your data folder under <code>{backup}</code>
							.
						</>
					) : (
						"The full backup is still in the data folder."
					)}
				</p>
			)}
			<p className="text-sm text-(--ancharr-secondary)">{text}</p>
			{lines.length > 0 && (
				<ul className="hub-caption list-disc space-y-1 pl-5 wrap-anywhere">
					{lines.map((line) => (
						<li key={line}>{line}</li>
					))}
					{more > 0 && <li>and {more} more</li>}
				</ul>
			)}
			{skipped && (
				<p className="hub-caption">Names are shown as they were stored.</p>
			)}
			<div className="flex flex-wrap gap-2">
				{notice.kind === "older-release" && (
					<Button className="h-11" disabled={busy} onClick={onReview}>
						Review changes
					</Button>
				)}
				{notice.file && (
					<Button asChild className="h-11" variant="secondary">
						<a href={`/api/kb?format=notice&id=${notice.id}`} download>
							Download file
						</a>
					</Button>
				)}
				<Button
					className="h-11"
					variant="secondary"
					disabled={busy}
					onClick={onDismiss}
				>
					Dismiss
				</Button>
			</div>
		</section>
	);
}

const urgency: NoticeKind[] = [
	"earlier-backup",
	"not-imported",
	"imported-partly",
	"older-release",
	"set-aside",
	"network-share",
	"fuse-folder",
	"imported",
];

const mostUrgent = (notices: readonly Notice[]): Notice | undefined =>
	[...notices].sort(
		(a, b) => urgency.indexOf(a.kind) - urgency.indexOf(b.kind),
	)[0];

const noticeTitle = ({ kind, count, detail }: Notice): string =>
	texts[kind](count, detail)[0];

/** The most important notice in one line, with the way to all of them. */
export function KnowledgeNoticeLink({
	notices,
}: {
	notices: readonly Notice[];
}): ReactElement | null {
	const first = mostUrgent(notices);
	if (!first) return null;
	const others = notices.length - 1;
	const them = first.count > 1 && first.kind !== "imported";
	return (
		<a className="briefing-inbox" href="#knowledge">
			<BookOpen aria-hidden />
			<span>
				<strong>{noticeTitle(first)}</strong>
				<span className="hub-caption block">
					Open Knowledge to see {them ? "them" : "it"}
					{others > 0 &&
						` and ${others} more ${others === 1 ? "notice" : "notices"}`}
				</span>
			</span>
		</a>
	);
}

/** Notices for an administrator. Stays empty when they cannot load. */
function useNotices(enabled = true): Notice[] {
	const [notices, setNotices] = useState<Notice[]>([]);
	useEffect(() => {
		if (!enabled) return;
		request("?format=notices")
			.then((response) => response.json())
			.then((body: { notices: Notice[] }) => setNotices(body.notices))
			.catch(() => undefined);
	}, [enabled]);
	return notices;
}

/** The most important notice in words, for the strip on Overview. */
export function useNoticeTitle(enabled: boolean): string | undefined {
	const first = mostUrgent(useNotices(enabled));
	return first && noticeTitle(first);
}

/** For the review, whose reader may never open Knowledge. */
export function KnowledgeNoticeLine(): ReactElement | null {
	return <KnowledgeNoticeLink notices={useNotices()} />;
}

/** What is left of a notice once it is dismissed. */
export function dismissedText({ backup, file }: Notice): string {
	if (backup) return `Dismissed. The backup stays in ${backup}.`;
	return file
		? "Dismissed. The backup stays in the data folder, under knowledge-backups."
		: "Dismissed.";
}

/** What an administrator should still look at. Reviewing opens the ordinary import preview. */
export function KnowledgeNotices({
	busy,
	onReview,
	onUnauthorized,
}: {
	busy: boolean;
	onReview: (file: File) => void;
	onUnauthorized: () => void;
}): ReactElement | null {
	const [notices, setNotices] = useState<Notice[]>([]);
	const [problem, setProblem] = useState("");
	const [dismissed, setDismissed] = useState("");

	const attempt = useCallback(
		async (work: () => Promise<void>, failed: string) => {
			setProblem("");
			try {
				await work();
			} catch (error) {
				if (error instanceof Response && error.status === 401)
					return onUnauthorized();
				setProblem(failed);
			}
		},
		[onUnauthorized],
	);
	useEffect(() => {
		void attempt(async () => {
			const body = await (await request("?format=notices")).json();
			setNotices((body as { notices: Notice[] }).notices);
		}, "Could not load knowledge notices. Reload to try again.");
	}, [attempt]);

	if (!notices.length && !problem && !dismissed) return null;
	return (
		<div className="space-y-3">
			{problem && (
				<p role="alert" className="hub-caption">
					{problem}
				</p>
			)}
			<output className="hub-caption block wrap-anywhere empty:hidden">
				{dismissed}
			</output>
			{notices.map((notice) => (
				<KnowledgeNoticeCard
					key={notice.id}
					notice={notice}
					busy={busy}
					onReview={() =>
						void attempt(async () => {
							const file = await request(`?format=notice&id=${notice.id}`);
							onReview(
								new File([await file.text()], "Changes from an older version"),
							);
						}, "Could not open these changes. Try again.")
					}
					onDismiss={() =>
						void attempt(async () => {
							await request("", { action: "dismiss-notice", id: notice.id });
							setNotices((all) => all.filter(({ id }) => id !== notice.id));
							setDismissed(dismissedText(notice));
						}, "Could not dismiss this notice. Try again.")
					}
				/>
			))}
		</div>
	);
}
