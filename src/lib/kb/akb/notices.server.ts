import fs from "node:fs";
import type Database from "better-sqlite3";

/**
 * What an admin should know about their knowledge records, kept with the app's own data until they
 * dismiss it. Nothing here is part of the knowledge base, its export or what an agent can read.
 */
export type NoticeKind =
	/** The knowledge file is older than what this database had seen. Its details are both times. */
	| "earlier-backup"
	/** Everything an earlier release held was imported. */
	| "imported"
	/** Records that could not be imported, with the reason for each. */
	| "not-imported"
	/** Records imported without a damaged detail, with its original text. */
	| "imported-partly"
	/** What an older release recorded after the import, as a portable archive to review. */
	| "older-release"
	/** An unused knowledge file was moved into the backup folder. */
	| "set-aside"
	/** The data folder is on a network share, where file locks may not hold. */
	| "network-share"
	/** The data folder is on a combined folder, such as Unraid's /mnt/user. */
	| "fuse-folder"
	/** A proxy forwards requests but is not trusted. Its detail is the proxy's socket address. */
	| "untrusted-proxy";

export interface Notice {
	id: number;
	kind: NoticeKind;
	createdAt: string;
	/** How many records it is about. */
	count: number;
	/**
	 * Fixed text with the quoted names of records, the name of a kept file, or a proxy's socket
	 * address. Never another value.
	 * For records left out, the last line counts those the others do not cover.
	 */
	detail: string[];
	/** Relative directory of the verified backup, absent on older notices. */
	backup?: string;
	/** Relative backup directory when no records survived this import. */
	emptyImportBackup?: string;
	/** Whether noticeFile has something to review or download. */
	file: boolean;
}

// Only these stored kinds prefix the reasons with a backup. Older notices start with a reason.
type StoredKind =
	| NoticeKind
	| "empty-import"
	| "skipped-records"
	| "skipped-fields";

function ensure(sqlite: Database.Database) {
	sqlite.exec(
		"CREATE TABLE IF NOT EXISTS ancharr_notices (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, count INTEGER NOT NULL, detail_json TEXT NOT NULL, file_json TEXT, dismissed_at INTEGER)",
	);
}

/** Record one event for the audit log and, when it needs attention, as a notice. */
export function recordKnowledgeEvent(
	sqlite: Database.Database,
	{
		action,
		detail,
		notice,
	}: {
		action: string;
		detail: string;
		notice?: Pick<
			Notice,
			"kind" | "count" | "detail" | "backup" | "emptyImportBackup"
		> & {
			file?: unknown;
		};
	},
) {
	sqlite
		.prepare(
			"INSERT INTO audit_log(actor,action,target,outcome,detail) VALUES('kb-sync',?,'knowledge-base','ok',?)",
		)
		.run(action, detail);
	if (!notice) return;
	ensure(sqlite);
	const details = notice.detail.slice(0, 50);
	let kind: StoredKind = notice.kind;
	const backup = notice.emptyImportBackup ?? notice.backup;
	if (backup && kind === "imported") details.unshift(backup);
	if (backup && (kind === "not-imported" || kind === "imported-partly")) {
		details.unshift(backup);
		if (kind === "imported-partly") kind = "skipped-fields";
		else kind = notice.emptyImportBackup ? "empty-import" : "skipped-records";
	}
	sqlite
		.prepare(
			"INSERT INTO ancharr_notices(kind,created_at,count,detail_json,file_json) VALUES(?,?,?,?,?)",
		)
		.run(
			kind,
			Date.now(),
			notice.count,
			JSON.stringify(details),
			notice.file === undefined ? null : JSON.stringify(notice.file),
		);
}

/** Default gateways from Linux's /proc/net/route; none elsewhere. */
function defaultGateways(routes: string): string[] {
	return routes
		.split("\n")
		.slice(1)
		.map((line) => line.trim().split(/\s+/))
		.filter(
			([, destination, gateway]) =>
				destination === "00000000" && gateway && gateway !== "00000000",
		)
		.map(([, , gateway = ""]) =>
			(gateway.match(/../g) ?? [])
				.reverse()
				.map((byte) => Number.parseInt(byte, 16))
				.join("."),
		);
}

function readRoutes(): string {
	try {
		return fs.readFileSync("/proc/net/route", "utf8");
	} catch {
		return "";
	}
}

/** Addresses Ancharr knows for a proxy: loopback, its default gateway, a saved proxy connection. */
function knownProxy(
	sqlite: Database.Database,
	peer: string,
	routes: string,
): boolean {
	if (/^127\./.test(peer) || peer === "::1") return true;
	if (defaultGateways(routes).includes(peer)) return true;
	const saved = sqlite
		.prepare<[], { url: string; pin: string | null }>(
			"SELECT base_url AS url, json_extract(config_json, '$.pin.address') AS pin FROM providers WHERE kind = 'proxy'",
		)
		.all();
	return saved.some(({ url, pin }) => {
		if (pin === peer) return true;
		try {
			return new URL(url).hostname.replace(/^\[|\]$/g, "") === peer;
		} catch {
			return false;
		}
	});
}

/**
 * Tell administrators once which proxy to trust. The address is the socket's, never a header's,
 * and only one Ancharr knows for a proxy: anyone else who sends X-Forwarded-For is not named.
 */
export function noteUntrustedProxy(
	sqlite: Database.Database,
	peer: string,
	routes = readRoutes(),
): void {
	const action = "auth.untrusted_proxy";
	if (
		!knownProxy(sqlite, peer, routes) ||
		sqlite.prepare("SELECT 1 FROM audit_log WHERE action=?").get(action)
	)
		return;
	recordKnowledgeEvent(sqlite, {
		action,
		detail: `A proxy at ${peer} forwards requests but is not in ANCHARR_TRUSTED_PROXIES.`,
		notice: { kind: "untrusted-proxy", count: 0, detail: [peer] },
	});
}

export function listNotices(sqlite: Database.Database): Notice[] {
	ensure(sqlite);
	return sqlite
		.prepare<
			[],
			{
				id: number;
				kind: StoredKind;
				at: number;
				count: number;
				detail: string;
				file: number;
			}
		>(
			"SELECT id,kind,created_at AS at,count,detail_json AS detail,file_json IS NOT NULL AS file FROM ancharr_notices WHERE dismissed_at IS NULL ORDER BY id",
		)
		.all()
		.map(({ at, kind, detail, file, ...row }): Notice => {
			const reasons = JSON.parse(detail) as string[];
			const empty = kind === "empty-import";
			let backup: string | undefined;
			if (kind === "imported") backup = reasons.shift();
			if (
				kind === "empty-import" ||
				kind === "skipped-records" ||
				kind === "skipped-fields"
			) {
				backup = reasons.shift();
				kind = kind === "skipped-fields" ? "imported-partly" : "not-imported";
			}
			return {
				...row,
				kind,
				...(backup && { backup }),
				...(empty && { emptyImportBackup: backup }),
				createdAt: new Date(at).toISOString(),
				detail: reasons,
				file: file === 1,
			};
		});
}

/** The records behind a notice, dismissed or not. */
export function noticeFile(
	sqlite: Database.Database,
	id: number,
): string | undefined {
	ensure(sqlite);
	return (
		sqlite
			.prepare<[number], string | null>(
				"SELECT file_json FROM ancharr_notices WHERE id=?",
			)
			.pluck()
			.get(id) ?? undefined
	);
}

/** Hide a notice. Its records stay, so nothing is lost by dismissing it. */
export function dismissNotice(sqlite: Database.Database, id: number): boolean {
	ensure(sqlite);
	return (
		sqlite
			.prepare(
				"UPDATE ancharr_notices SET dismissed_at=? WHERE id=? AND dismissed_at IS NULL",
			)
			.run(Date.now(), id).changes > 0
	);
}
