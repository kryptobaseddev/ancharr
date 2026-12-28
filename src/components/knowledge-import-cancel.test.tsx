import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import { KnowledgeExplorer } from "./knowledge-explorer";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Beside the import, and each with its own requests.
vi.mock("./assistant-memory", () => ({ AssistantMemory: () => null }));
vi.mock("./knowledge-notices", () => ({ KnowledgeNotices: () => null }));
vi.mock("./proxy-question", () => ({ ProxyQuestion: () => null }));

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
});

const host = (id: string, ip: string) => ({
	id,
	name: `Host ${id}`,
	role: "Server",
	ip,
});
const current = parseKnowledgeArchive({
	version: 1,
	inventory: { hosts: [host("nas", "192.0.2.10")] },
	facts: [],
});
const incoming = {
	version: 1,
	inventory: { hosts: [host("compute", "192.0.2.30")] },
	facts: [],
};

/** The screen with the chosen file under review, and every body it posted. */
async function review() {
	const posted: { action?: string }[] = [];
	vi.stubGlobal("navigator", { onLine: true });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_: unknown, init?: RequestInit) => {
			if (init?.method !== "POST")
				return Response.json(current, {
					headers: { "X-Ancharr-KB-Revision": "a".repeat(64) },
				});
			const body = JSON.parse(String(init.body));
			posted.push(body);
			return Response.json(
				body.action === "preview" ? parseKnowledgeArchive(body.data) : {},
			);
		}),
	);
	await act(async () => {
		tree = create(
			<QueryClientProvider client={new QueryClient()}>
				<KnowledgeExplorer
					archive={current}
					sample={false}
					canManage
					onArchive={() => {}}
					onUnauthorized={() => {}}
				/>
			</QueryClientProvider>,
			{ createNodeMock: () => ({ focus() {} }) },
		);
	});
	const text = JSON.stringify(incoming);
	await act(async () => {
		tree?.root.findByProps({ type: "file" }).props.onChange({
			target: {
				files: [
					{ name: "import.json", size: text.length, text: async () => text },
				],
				value: "import.json",
			},
		});
	});
	return posted;
}
const press = (label: string) =>
	act(async () => {
		tree?.root
			.findAllByType("button")
			.find((button) => button.props.children === label)
			?.props.onClick();
	});
const shown = () => JSON.stringify(tree?.toJSON());

it("writes nothing when a previewed import is canceled", async () => {
	const posted = await review();
	expect(shown()).toContain("Host compute");
	await press("Cancel import");
	expect(shown()).toContain("Import canceled. No changes were written.");
	expect(shown()).not.toContain("Host compute");
	expect(posted.map(({ action }) => action)).toEqual(["preview"]);
});

it("writes the previewed import only once it is confirmed", async () => {
	const posted = await review();
	expect(posted).toHaveLength(1);
	await press("Confirm import");
	expect(posted).toHaveLength(2);
	expect(posted[1]?.action).toBe("import");
	expect(JSON.stringify(posted[1])).toContain("Host compute");
});
