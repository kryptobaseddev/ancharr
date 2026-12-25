import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Notice } from "#/lib/kb/akb/notices.server";
import {
	dismissedText,
	KnowledgeNoticeCard,
	KnowledgeNoticeLink,
} from "./knowledge-notices";

const render = (notice: Partial<Notice>) =>
	renderToStaticMarkup(
		<KnowledgeNoticeCard
			notice={{
				id: 7,
				kind: "not-imported",
				createdAt: "2026-12-24T00:00:00.000Z",
				count: 1,
				detail: ["service:media: not valid: port"],
				file: true,
				...notice,
			}}
			busy={false}
			onReview={() => undefined}
			onDismiss={() => undefined}
		/>,
	);

it("says how many records were not imported and why, and offers them as a file", () => {
	const detail = Array.from(
		{ length: 5 },
		(_, i) => `fact:n${i}: not valid: title`,
	);
	// The import wrote the last line, because one line may stand for several records.
	const html = render({
		count: 60,
		detail: [...detail, "and 55 more in the file"],
	});
	expect(html).toContain("60 records could not be imported");
	expect(html).toContain("fact:n4: not valid: title");
	expect(html.match(/ more/g)).toHaveLength(1);
	expect(html).toContain("and 55 more in the file");
	expect(html).toContain("Names are shown as they were stored.");
	expect(html).toContain("/api/kb?format=notice&amp;id=7");
	expect(html).not.toContain("Review changes");
});

it("keeps a failed import separate from the records already in Knowledge", () => {
	const emptyImportBackup = "knowledge-backups/before-akb-example";
	const html = render({ emptyImportBackup });
	expect(html).toContain("No records from this import were added");
	expect(html).toContain(emptyImportBackup);
	expect(html).toContain("1 record could not be imported");
	expect(html).toContain("service:media: not valid: port");
	expect(html).toContain("Download file");
	expect(html).not.toMatch(/Everything else was imported|and 1 more/);
	const mixed = render({ detail: [emptyImportBackup] });
	expect(mixed).not.toMatch(
		/No records from this import|Everything else was imported/,
	);
});

it("names the backup even when records or fields were only partly imported", () => {
	const backup = "knowledge-backups/before-akb-example";
	for (const kind of ["not-imported", "imported-partly"] as const) {
		const html = render({ kind, backup });
		expect(html).toContain(backup);
		expect(html).not.toContain("No records from this import");
	}
	expect(render({})).toContain("The full backup is still in the data folder.");
});

const base: Notice = {
	id: 1,
	kind: "imported",
	createdAt: "2026-12-24T00:00:00.000Z",
	count: 6,
	detail: [],
	backup: "knowledge-backups/before-akb-example",
	file: false,
};

it("says calmly that everything was imported, how much and where the backup is", () => {
	const html = render({ ...base });
	expect(html).toContain("Your knowledge from 0.3 was imported");
	expect(html).toContain("6 records were imported and checked");
	expect(html).toContain("in the new knowledge base (AKB), with history");
	expect(html).toContain(base.backup);
	expect(html).toContain("Nothing was left out.");
	expect(html).not.toMatch(/Download|<ul|Names are shown/);
	const extra = "Extra details of 2 records had no place.";
	const partly = render({ ...base, detail: [extra] });
	expect(partly).toContain(extra);
	expect(partly).not.toMatch(/Nothing was left out| more/);
});

it("shows the most important notice on the briefing, with the way to Knowledge", () => {
	const line = (notices: Notice[]) =>
		renderToStaticMarkup(<KnowledgeNoticeLink notices={notices} />);
	expect(line([])).toBe("");
	const html = line([base, { ...base, id: 2, kind: "not-imported", count: 8 }]);
	expect(html).toContain("8 records could not be imported");
	expect(html).toContain('href="#knowledge"');
	expect(html).toContain("Open Knowledge to see them and 1 more notice");
	const clean = line([base]);
	expect(clean).toContain("Your knowledge from 0.3 was imported");
	expect(clean).toContain("Open Knowledge to see it<");
});

it("puts a knowledge file from an earlier backup first, with both times and the way back", () => {
	const times = ["2026-12-23T08:00:00.000Z", "2026-12-24T09:30:00.000Z"];
	const earlier = { ...base, id: 3, kind: "earlier-backup" as const, count: 0 };
	const html = render({ ...earlier, backup: undefined, detail: times });
	for (const at of times)
		expect(html).toContain(
			new Date(at).toLocaleString(undefined, {
				dateStyle: "medium",
				timeStyle: "short",
			}),
		);
	expect(html).toContain("from the same backup");
	expect(html).not.toMatch(/<ul|Download|Review/);
	const line = renderToStaticMarkup(
		<KnowledgeNoticeLink
			notices={[
				{ ...base, kind: "not-imported", count: 8 },
				{ ...earlier, detail: times },
			]}
		/>,
	);
	expect(line).toContain("from an earlier backup");
	expect(line).toContain("Open Knowledge to see it and 1 more notice");
});

it("says where the backup stays once a notice is dismissed", () => {
	expect(dismissedText(base)).toBe(
		"Dismissed. The backup stays in knowledge-backups/before-akb-example.",
	);
	expect(dismissedText({ ...base, backup: undefined, file: true })).toContain(
		"under knowledge-backups",
	);
	expect(dismissedText({ ...base, backup: undefined })).toBe("Dismissed.");
});

it("opens an older version's changes for review, and only names a file that was set aside", () => {
	const older = render({ kind: "older-release", detail: ["host:nas"] });
	expect(older).toContain("changed 1 record<");
	expect(older).toContain("Review changes");
	expect(
		render({ kind: "older-release", count: 9, detail: Array(7).fill("x") }),
	).toContain("and 4 more<");
	const partly = render({ kind: "imported-partly" });
	expect(partly).toContain("1 record was imported without a damaged detail");
	expect(partly).toContain("Everything else about it was imported");
	const share = render({
		kind: "network-share",
		count: 0,
		detail: [],
		file: false,
	});
	expect(share).toContain("on a network share");
	expect(share).not.toContain("<ul");
	expect(
		render({ kind: "fuse-folder", count: 0, detail: [], file: false }),
	).toContain("/mnt/cache/appdata");
	const proxy = render({
		kind: "untrusted-proxy",
		count: 0,
		detail: ["172.17.0.1"],
		file: false,
	});
	expect(proxy).toContain("Ancharr cannot tell who signs in");
	expect(proxy).toContain("Set ANCHARR_TRUSTED_PROXIES to 172.17.0.1");
	expect(proxy).not.toMatch(/<ul|Review changes|Download/);
	const kept = render({
		kind: "set-aside",
		detail: ["knowledge-backups/set-aside-knowledge-1.db"],
		file: false,
	});
	expect(kept).toContain("knowledge-backups/set-aside-knowledge-1.db");
	expect(kept).not.toMatch(/Review changes|Download/);
});
