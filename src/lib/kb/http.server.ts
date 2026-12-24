import { z } from "zod";

import { ActionFailure } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import {
	akbMirrorStatus,
	compileAgentContextPack,
	ensureKnowledgeBaseLoaded,
	exportKnowledgeBase,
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
} from "#/lib/mcp/tools";

const maxBodyBytes = 4 * 1024 * 1024;
const noStore = { "Cache-Control": "no-store" };
const writeSchema = z.union([
	z.strictObject({ action: z.literal("resync") }),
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

async function readKnowledge(url: URL): Promise<Response> {
	const format = url.searchParams.get("format") ?? "json";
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
		case "workspace": {
			const archive = await exportKnowledgeBase();
			const revision = knowledgeRevision(archive);
			return Response.json(archive, {
				headers: { ...noStore, [kbRevisionHeader]: revision },
			});
		}
		case "export": {
			const archive = await exportKnowledgeBase();
			const revision = knowledgeRevision(archive);
			return Response.json(archive, {
				headers: {
					...noStore,
					[kbRevisionHeader]: revision,
					"Content-Disposition": 'attachment; filename="ancharr-kb.json"',
				},
			});
		}
		// Admin-only and read-only, like export: the akb mirror's state (T062).
		case "akb":
			return Response.json(
				{ ok: true, akbMirror: await akbMirrorStatus() },
				{ headers: noStore },
			);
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

async function writeKnowledge(request: Request): Promise<Response> {
	const body = await readJson(request, maxBodyBytes);
	const parsed = writeSchema.safeParse(body);
	if (!parsed.success) return failure(400, "Invalid knowledge base request");

	if ("action" in parsed.data) {
		const { hostsCount, servicesCount, factsCount } =
			parsed.data.action === "import"
				? await importKnowledgeBase(parsed.data.data, parsed.data.expected)
				: await ensureKnowledgeBaseLoaded(true);
		return Response.json(
			{ ok: true, hostsCount, servicesCount, factsCount },
			{ headers: noStore },
		);
	}
	// An authenticated admin posting the exact fact is the approval for that admin-originated write.
	const { job } = await invokeAction("kb_record_fact", parsed.data, "ui");
	if (!job) return failure(500, "Missing write proposal");
	const { result: fact } = await approveProposal(job.id, job.planHash);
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
		request.method === "GET" && (format === "json" || format === "workspace")
			? "member"
			: "admin",
	);
	if (viewer instanceof Response) return viewer;
	return runAsSignedInUser(viewer, () => respond(request));
}

async function respond(request: Request): Promise<Response> {
	try {
		if (request.method === "GET")
			return await readKnowledge(new URL(request.url));
		if (request.method === "POST") return await writeKnowledge(request);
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
			return failure(error.status, error.message);
		return error instanceof KnowledgeValidationError
			? failure(400, "Invalid knowledge base data")
			: failure(500, "Knowledge base unavailable");
	}
}
