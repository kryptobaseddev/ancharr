import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
	ActionJournal,
	agentTools,
	approvableJobs,
	type Catalog,
	type Job,
} from "#/components/action-journal";

function job(over: Partial<Job>): Job {
	return {
		id: "00000000-0000-4000-8000-000000000001",
		target: "synthetic-target",
		action: "kb_record_fact",
		actor: "mcp",
		input: { secret: "synthetic-input-value" },
		planHash: "a".repeat(64),
		status: "pending",
		createdAt: "2026-01-01T00:00:00.000Z",
		expiresAt: "2026-01-01T00:05:00.000Z",
		steps: [{ name: "preview", status: "pending" }],
		...over,
	};
}

const catalog: Catalog = {
	actions: [
		{ name: "kb_search", risk: "read", uiOnly: false },
		{ name: "kb_record_fact", risk: "write", uiOnly: false },
		{ name: "provision_private_route", risk: "write", uiOnly: true },
		{ name: "tag_tailscale_nas", risk: "write", uiOnly: true },
	],
	jobs: [
		job({ id: "11111111-aaaa", actor: "mcp" }),
		job({ id: "22222222-bbbb", actor: "hub-ai" }),
		job({ id: "33333333-cccc", actor: "ui" }),
		job({
			id: "44444444-dddd",
			action: "provision_private_route",
			actor: "mcp",
		}),
		job({ id: "55555555-eeee", action: "tag_tailscale_nas", actor: "ui" }),
		job({ id: "66666666-ffff", action: "unlisted_action" }),
		job({ id: "77777777-0000", status: "succeeded" }),
		job({ id: "88888888-0000", actor: "kb-sync" }),
		job({ id: "99999999-0000", actor: "" }),
	],
};

it("offers generic approval only for listed MCP or Hub AI proposals, never UI-only, UI or unknown origin, or unlisted jobs", () => {
	expect(approvableJobs(catalog).map((entry) => entry.id)).toEqual([
		"11111111-aaaa",
		"22222222-bbbb",
	]);
	expect(agentTools(catalog).map((action) => action.name)).toEqual([
		"kb_search",
		"kb_record_fact",
	]);
	const noFlag = {
		actions: [{ name: "kb_record_fact", risk: "write" }],
		jobs: [job({})],
	} as unknown as Catalog;
	expect(approvableJobs(noFlag)).toEqual([]);
	expect(agentTools(noFlag)).toEqual([]);
});

it("renders a collapsed read-only journal with unknown outcomes and no payloads or buttons", () => {
	const html = renderToStaticMarkup(
		<ActionJournal
			jobs={[
				job({
					id: "88888888-1111-4000-8000-000000000000",
					action: "provision_private_route",
					actor: "ui",
					status: "running",
					steps: [
						{ name: "approval", status: "approved" },
						{ name: "apply", status: "running" },
					],
				}),
				job({ id: "99999999-2222", status: "unverified", actor: "mcp" }),
			]}
		/>,
	);
	expect(html).toMatch(/^<details class="hub-card"><summary/);
	expect(html).not.toContain("<details open");
	expect(html).toContain("Action journal · 2 recent");
	expect(html).toContain("provision_private_route · synthetic-target");
	expect(html).toContain("#88888888 · running · Ancharr screen");
	expect(html).toContain("#99999999 · unverified · MCP agent");
	expect(html).toContain("Steps: approval approved, apply running");
	expect(html).toContain("In progress or interrupted. Check before retrying.");
	expect(html.match(/Outcome unknown/g)).toHaveLength(1);
	expect(html).not.toContain("failed");
	expect(html).toContain("media requests");
	expect(html).toContain("re-open the flow");
	expect(html).not.toContain("88888888-1111");
	expect(html).not.toContain("synthetic-input-value");
	expect(html).not.toContain("a".repeat(64));
	expect(html).not.toMatch(/<button|<form|<input/);
	expect(renderToStaticMarkup(<ActionJournal jobs={[]} />)).toContain(
		"No actions recorded yet.",
	);
});
