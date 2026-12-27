import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
	ActionJournal,
	agentTools,
	approvableJobs,
	type Catalog,
	decisionNotice,
	type Job,
	proposalStatus,
	reviewableJobs,
} from "#/components/action-journal";

import { ProposalActions } from "./hub-ai";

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

it("says what an approved step really did", () => {
	const note = "The run is cancelled.";
	expect(
		decisionNotice(job({ status: "succeeded", result: { note } }), "approve"),
	).toContain(`succeeded · ${note}`);
});

it("identifies a verified rejection without mistaking an unknown outcome or failed write for one", () => {
	const rejected = job({
		status: "failed",
		steps: [{ name: "akb", status: "rejected" }],
	});
	expect(decisionNotice(rejected, "reject")).toContain(
		"Proposal rejected. Nothing was published.",
	);
	const html = renderToStaticMarkup(<ActionJournal jobs={[rejected]} />);
	expect(html).toContain("rejected · MCP agent");
	expect(html).not.toContain("failed");
	expect(decisionNotice(job({ status: "failed" }), "reject")).toContain(
		"not confirmed",
	);
	// A proposal declined in the journal itself changed nothing.
	expect(
		decisionNotice(
			job({
				status: "failed",
				steps: [{ name: "approval", status: "rejected" }],
			}),
			"reject",
		),
	).toContain("Proposal rejected. Nothing was changed.");
	for (const decision of ["approve", "reject"] as const) {
		const message = decisionNotice(
			{ ...rejected, status: "unverified" },
			decision,
		);
		expect(message).toContain("Outcome unknown");
		expect(message).not.toMatch(/approved|rejected|published/i);
	}
});

it("offers rejection next to approval only on eligible proposals and never reopens an expired plan", () => {
	const render = (entry: Job) =>
		renderToStaticMarkup(
			<ProposalActions job={entry} busy={false} decide={() => undefined} />,
		);
	const pending = job({ canReject: true });
	expect(render(pending)).toContain("Approve and apply");
	expect(render(pending)).toContain(
		'aria-label="Reject kb_record_fact for synthetic-target"',
	);
	expect(render(job({}))).not.toContain("Reject");
	for (const status of ["expired", "stale"]) {
		const dismiss = job({ status, canReject: true });
		const list = {
			...catalog,
			jobs: [dismiss, job({ status }), job({ status: "unverified" })],
		};
		expect(reviewableJobs(list)).toEqual([dismiss]);
		expect(approvableJobs(list)).toEqual([]);
		expect(render(dismiss)).toContain("Reject");
		expect(render(dismiss)).not.toContain("Approve");
	}
});

it("offers rejection alone for server-marked interrupted agent submissions", () => {
	const interrupted = job({ status: "unverified", canReject: true });
	const assistant = job({ ...interrupted, id: "assistant", actor: "hub-ai" });
	const unknown = job({ status: "unverified" });
	const list = {
		...catalog,
		jobs: [
			interrupted,
			assistant,
			unknown,
			job({ ...interrupted, canReject: false }),
			job({ ...interrupted, actor: "ui" }),
			job({ ...interrupted, actor: "kb-sync" }),
			job({ ...interrupted, action: "missing" }),
			job({ ...interrupted, action: "kb_search" }),
			job({ ...interrupted, action: "provision_private_route" }),
			job({ ...interrupted, status: "running" }),
		],
	};
	expect(reviewableJobs(list)).toEqual([interrupted, assistant]);
	expect(approvableJobs(list)).toEqual([]);
	const render = (entry: Job) =>
		renderToStaticMarkup(
			<ProposalActions job={entry} busy={false} decide={() => undefined} />,
		);
	const message = "Submission interrupted. You can only reject this proposal.";
	for (const entry of [interrupted, assistant]) {
		expect(proposalStatus(entry)).toBe(message);
		expect(render(entry)).toContain(
			'aria-label="Reject kb_record_fact for synthetic-target"',
		);
		expect(render(entry)).not.toContain("Approve");
	}
	expect(render(unknown)).not.toContain("<button");
	expect(render(job({ ...interrupted, status: "running" }))).not.toContain(
		"<button",
	);
	const html = renderToStaticMarkup(
		<ActionJournal jobs={[assistant, unknown]} />,
	);
	expect(html).toContain(message);
	expect(html.match(/Outcome unknown/g)).toHaveLength(1);
	expect(html).not.toMatch(/<button|synthetic-input-value/);
});

it("leads a proposed scene to the page that says what it switches", () => {
	const html = renderToStaticMarkup(
		<ProposalActions
			job={
				{
					id: "scene",
					action: "home_turn_on_scene",
					actor: "hub-ai",
					status: "pending",
					target: "home-assistant:home:scene.movie_night",
					planHash: "0".repeat(64),
					expiresAt: "2026-01-10T12:00:00.000Z",
					canReject: true,
					input: {},
				} as Parameters<typeof ProposalActions>[0]["job"]
			}
			busy={false}
			decide={() => undefined}
		/>,
	);
	expect(html).toContain('href="#smart"');
	expect(html).toContain("Reject");
	expect(html).not.toContain("Approve");
});

it("does not approve a Docker restart from the general proposal list", () => {
	const restart = job({
		action: "docker_container_restart",
		actor: "ui",
		input: {
			providerId: "dock-1",
			containerId: "a".repeat(64),
			observed: { id: "a".repeat(64), state: "running" },
		},
	});
	const html = renderToStaticMarkup(
		<ProposalActions job={restart} busy={false} decide={() => undefined} />,
	);
	expect(html).not.toContain("Approve and apply");
	expect(approvableJobs({ ...catalog, jobs: [restart] })).toEqual([]);
});
