import { z } from "zod";
import { sqlite } from "#/db";

import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import { knownDevices } from "#/lib/adapters/registry.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";
import { deviceAt, withAsked } from "#/lib/discovery/identity";
import { askedHosts } from "#/lib/discovery/store.server";
import { readJson } from "#/lib/json.server";
import {
	undoAgentKnowledge,
	undoRefusal,
} from "#/lib/kb/akb/agent-undo.server";
import {
	changeAnswer,
	forget,
	recallMemory,
	rememberPreference,
} from "#/lib/kb/akb/memory.server";
import {
	dismissNotice,
	listNotices,
	noticeFile,
} from "#/lib/kb/akb/notices.server";
import { listSyncedProviderReadings } from "#/lib/kb/akb/provider-sync.server";
import { removeEntry } from "#/lib/kb/akb/removal.server";
import { retryPrimary } from "#/lib/kb/akb/runtime.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import {
	compileAgentContextPack,
	confirmNote,
	exportKnowledgeBase,
	exportMarked,
	getFullKnowledgeSnapshot,
	importKnowledgeBase,
	KnowledgeChangedError,
	KnowledgeValidationError,
	knowledgeRevision,
	searchKnowledgeBase,
} from "#/lib/kb/engine.server";
import {
	approveProposal,
	invokeAction,
	kbRecordFactInputSchema,
	kbSearchInputSchema,
	searchLists,
} from "#/lib/mcp/tools";
import { canManageHub } from "#/lib/organization.server";
import { proveOwner } from "#/lib/owner-proof.server";

const maxBodyBytes = 4 * 1024 * 1024;
const noStore = { "Cache-Control": "no-store" };
const postSchema = z.union([
	z.strictObject({ action: z.literal("preview"), data: z.unknown() }),
	// Try again to open the knowledge base, or to import an earlier release's records.
	z.strictObject({ action: z.literal("retry") }),
	// The owner says one of the assistant's notes is right, or removes an entry.
	z.strictObject({ action: z.literal("confirm"), slug: z.string().max(256) }),
	z.strictObject({ action: z.literal("remove"), ref: z.string().max(512) }),
	z.strictObject({
		action: z.literal("undo-remove"),
		run: z.string().regex(/^remove\.[0-9a-f-]{36}$/),
	}),
	// What the assistants remember. Each names the version the owner was looking at (or null for a new preference).
	z.strictObject({
		action: z.literal("set-preference"),
		topic: z.string().max(80),
		value: z.string().max(2000),
		expected: z.string().max(256).nullable(),
	}),
	z.strictObject({
		action: z.literal("change-answer"),
		questionId: z.string().max(256),
		answer: z.string().max(8000),
		expected: z.string().max(256),
	}),
	z.strictObject({
		action: z.literal("forget"),
		item: z.union([
			z.strictObject({ topic: z.string().max(80) }),
			z.strictObject({ questionId: z.string().max(256) }),
		]),
		expected: z.string().max(256),
	}),
	z.strictObject({
		action: z.literal("dismiss-notice"),
		id: z.number().int().positive(),
	}),
	z.strictObject({
		action: z.literal("import"),
		data: z.unknown(),
		// Optional: the export revision the owner previewed against. Older clients omit it.
		expected: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
	}),
	kbRecordFactInputSchema.strict(),
]);

export const kbRevisionHeader = "X-Ancharr-KB-Revision";

function failure(status: number, error: string): Response {
	return Response.json({ ok: false, error }, { status, headers: noStore });
}

function strictNumber(raw: string | null): number {
	if (raw === null || raw === "" || raw.trim() !== raw) return Number.NaN;
	return Number(raw);
}

const searchParameters = new Set([
	"format",
	"list",
	"q",
	"filter",
	"sort",
	"limit",
	"offset",
]);

/** ?list=&q=&filter=field:op:value&sort=field:direction&limit=&offset= as the search action's input. */
function searchInput(params: URLSearchParams) {
	const list = params.get("list") ?? "inventory";
	const fields: Record<string, { type: string }> = Object.hasOwn(
		searchLists,
		list,
	)
		? searchLists[list as keyof typeof searchLists].fields
		: {};
	const count = (name: string) =>
		params.has(name) ? strictNumber(params.get(name)) : undefined;
	const sort = (() => {
		if (!params.has("sort")) return undefined;
		const [field, ...rest] = (params.get("sort") ?? "").split(":");
		return rest.length > 0 ? { field, direction: rest.join(":") } : { field };
	})();
	// Only filter may repeat. The action refuses this field, as it does any it does not know.
	const unknown = [...params.keys()].filter(
		(name) =>
			!searchParameters.has(name) ||
			(name !== "filter" && params.getAll(name).length > 1),
	);
	return {
		...(unknown.length > 0 && { unknown }),
		list,
		search: params.get("q") ?? "",
		filters: params.getAll("filter").map((text) => {
			// The value keeps its own colons, as an address has.
			const [field, op, ...rest] = text.split(":");
			const value = rest.join(":");
			return {
				field,
				op,
				value:
					Object.hasOwn(fields, field) && fields[field].type === "number"
						? strictNumber(value)
						: value,
			};
		}),
		...(sort && { sort }),
		limit: count("limit"),
		offset: count("offset"),
	};
}

async function readKnowledge(url: URL): Promise<Response> {
	const format = url.searchParams.get("format") ?? "json";
	if (format === "search") {
		// The action Hub AI and MCP call, so one query means the same on every surface.
		const { result } = await invokeAction(
			"inventory_search",
			searchInput(url.searchParams),
			"ui",
		);
		return Response.json(result, { headers: noStore });
	}
	if (format === "notices")
		return Response.json(
			{ notices: listNotices(sqlite) },
			{ headers: noStore },
		);
	if (format === "memory") {
		const q = url.searchParams.get("q")?.trim() || undefined;
		const after = url.searchParams.get("after") ?? undefined;
		const rawLimit = Number(url.searchParams.get("limit"));
		const limit =
			Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 1000
				? rawLimit
				: 1000;
		return Response.json(
			{ items: await recallMemory({ query: q, after, limit }) },
			{ headers: noStore },
		);
	}
	if (format === "notice") {
		const text = noticeFile(sqlite, Number(url.searchParams.get("id")));
		if (!text) return failure(404, "Unknown notice");
		// Indented, because an owner reads it.
		return new Response(JSON.stringify(JSON.parse(text), null, 2), {
			headers: {
				...noStore,
				"Content-Type": "application/json",
				"Content-Disposition":
					'attachment; filename="ancharr-kept-records.json"',
			},
		});
	}
	const params = kbSearchInputSchema.safeParse({
		query: url.searchParams.get("q") ?? "",
		scope: url.searchParams.get("scope") ?? "all",
	});
	if (!params.success) return failure(400, "Invalid search parameters");

	switch (format) {
		case "markdown":
			return new Response(await compileAgentContextPack(), {
				headers: { ...noStore, "Content-Type": "text/markdown; charset=utf-8" },
			});
		// Same records members already read as JSON, in archive shape for the hub workspace.
		case "workspace":
		case "export": {
			const records = parseKnowledgeArchive(await exportKnowledgeBase());
			const archive = parseKnowledgeArchive(await exportMarked(records));
			const headers = new Headers(noStore);
			// The revision is of the records themselves. A mark is only for the reader.
			headers.set(kbRevisionHeader, knowledgeRevision(records));
			if (format === "export")
				headers.set(
					"Content-Disposition",
					'attachment; filename="ancharr-kb.json"',
				);
			return Response.json(archive, { headers });
		}
		// What connected servers know about the recorded devices. Beside the records, so that no
		// export and no prompt carries it.
		case "devices": {
			const { hosts } = await getFullKnowledgeSnapshot();
			const known = withAsked(knownDevices(), askedHosts());
			const devices = Object.fromEntries(
				hosts.flatMap(({ id, ip }) => {
					const device = deviceAt(known, ip);
					return device ? [[id, device]] : [];
				}),
			);
			return Response.json({ devices }, { headers: noStore });
		}
		case "readings": {
			const providerId =
				url.searchParams.get("providerId")?.trim() || undefined;
			const readings = await listSyncedProviderReadings({ providerId });
			return Response.json({ readings }, { headers: noStore });
		}
		case "json": {
			const { query, scope } = params.data;
			const snapshot =
				query || url.searchParams.has("scope")
					? await searchKnowledgeBase(query, scope)
					: await getFullKnowledgeSnapshot();
			return Response.json(snapshot, { headers: noStore });
		}
		default:
			return failure(400, "Invalid format");
	}
}

async function writeKnowledge(
	request: Request,
	viewer: AuthSession,
): Promise<Response> {
	const body = await readJson(request, maxBodyBytes);
	const parsed = postSchema.safeParse(body);
	if (!parsed.success) return failure(400, "Invalid knowledge base request");

	if ("action" in parsed.data) {
		// Validate only the upload, without loading, merging or returning local inventory.
		if (parsed.data.action === "preview")
			return Response.json(parseKnowledgeArchive(parsed.data.data), {
				headers: noStore,
			});
		if (parsed.data.action === "retry") {
			await retryPrimary();
			return Response.json({ ok: true }, { headers: noStore });
		}
		if (parsed.data.action === "confirm") {
			await confirmNote(parsed.data.slug, proveOwner(viewer, "confirm"));
			return Response.json({ ok: true }, { headers: noStore });
		}
		if (parsed.data.action === "remove") {
			const run = await removeEntry(
				parsed.data.ref,
				proveOwner(viewer, "remove"),
			);
			return Response.json({ ok: true, run }, { headers: noStore });
		}
		if (parsed.data.action === "undo-remove") {
			const entries = await undoAgentKnowledge(
				{ runId: parsed.data.run, whole: true },
				proveOwner(viewer, "undo"),
			);
			const refused = undoRefusal(entries);
			return refused
				? failure(409, refused)
				: Response.json({ ok: true }, { headers: noStore });
		}
		if (parsed.data.action === "set-preference") {
			const { topic, value, expected } = parsed.data;
			const proof = proveOwner(viewer, "preference");
			await rememberPreference({ topic, value }, proof, expected);
			auditAction("ui", "kb.preference", "ok", topic);
			return Response.json({ ok: true }, { headers: noStore });
		}
		if (parsed.data.action === "change-answer") {
			const { expected, ...change } = parsed.data;
			await changeAnswer(change, expected, proveOwner(viewer, "answer"));
			return Response.json({ ok: true }, { headers: noStore });
		}
		if (parsed.data.action === "forget") {
			const { item, expected } = parsed.data;
			await forget(item, expected, proveOwner(viewer, "remove"));
			return Response.json({ ok: true }, { headers: noStore });
		}
		if (parsed.data.action === "dismiss-notice") {
			if (!dismissNotice(sqlite, parsed.data.id))
				return failure(404, "Unknown notice");
			auditAction("ui", "kb.notice_dismiss", "ok", String(parsed.data.id));
			return Response.json({ ok: true }, { headers: noStore });
		}
		const { hostsCount, servicesCount, factsCount } = await importKnowledgeBase(
			parsed.data.data,
			proveOwner(viewer, "import"),
			parsed.data.expected,
		);
		return Response.json(
			{ ok: true, hostsCount, servicesCount, factsCount },
			{ headers: noStore },
		);
	}
	// An authenticated admin posting the exact fact is the approval for that admin-originated write.
	const { job } = await invokeAction("kb_record_fact", parsed.data, "ui");
	if (!job) return failure(500, "Missing write proposal");
	const { status, result: fact } = await approveProposal(
		job.id,
		job.planHash,
		proveOwner(viewer, "approve"),
	);
	if (status !== "succeeded" || !fact)
		return failure(500, "Knowledge write could not be verified");
	return Response.json({ ok: true, fact }, { status: 201, headers: noStore });
}

/** Keep private topology and validation failures out of shared caches and logs. */
export async function handleKbRequest(request: Request): Promise<Response> {
	// Machine credentials (API keys or bearer tokens) must never reach the KB; agents use MCP.
	if (request.headers.has("x-api-key") || request.headers.has("authorization"))
		return failure(401, "User session required");
	// Members may browse the inventory; the agent pack, export and every write are admin-only.
	const format = new URL(request.url).searchParams.get("format") ?? "json";
	const viewer = await authorize(
		request,
		request.method === "GET" &&
			["json", "workspace", "devices", "readings", "search"].includes(format)
			? "member"
			: "admin",
	);
	if (viewer instanceof Response) return viewer;
	return runAsSignedInUser(viewer, () => respond(request, viewer));
}

async function respond(
	request: Request,
	viewer: AuthSession,
): Promise<Response> {
	try {
		if (request.method === "GET")
			return await readKnowledge(new URL(request.url));
		if (request.method === "POST") return await writeKnowledge(request, viewer);
		return failure(405, "Method not allowed");
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof KnowledgeChangedError)
			return Response.json(
				{
					ok: false,
					error:
						"The knowledge base changed since this preview. Review the updated preview, then confirm again.",
					code: "kb_changed",
				},
				{ status: 409, headers: noStore },
			);
		if (error instanceof ActionFailure)
			return Response.json(
				{
					ok: false,
					error:
						error instanceof KnowledgeUnavailable && canManageHub(viewer.user)
							? error.detail
							: error.message,
					...(error instanceof KnowledgeUnavailable && {
						code: "kb_unavailable",
					}),
				},
				{ status: error.status, headers: noStore },
			);
		return error instanceof KnowledgeValidationError
			? failure(400, "Invalid knowledge base data")
			: failure(500, "Knowledge base unavailable");
	}
}
