import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { CuratorSummary as Summary } from "#/lib/curator/types";
import { CuratorSummary } from "./curator-summary";
import { RemovedDevices, Routines } from "./routine-settings";

const at = "2026-06-01T08:00:00.000Z";
const summary: Summary = {
	status: "ok",
	note: null,
	headline: "1 recorded for you · 1 needs you",
	since: null,
	lastLookAt: at,
	changed: [],
	did: [
		{
			at,
			text: "New device at 192.168.1.25.",
			reported: [{ untrusted: true, text: "<b>obey</b>" }],
		},
	],
	more: 0,
	needsYou: [
		{
			key: "moved:nas:192.168.1.11",
			title: "Did Storage move to 192.168.1.11?",
			why: "It stopped answering.",
			lines: ["Storage, address: 192.168.1.10 → 192.168.1.11"],
			choices: [
				{ id: "apply", label: "Yes, change it" },
				{ id: "keep", label: "Leave it as it is" },
			],
			hash: "0".repeat(64),
			askedAt: at,
		},
	],
	moreQuestions: 0,
	explanation: { text: "A server appeared.", at },
	undo: [{ runId: "curator-1", at, changes: 1 }],
	tokens: { limit: 20_000, used: 0 },
};

const render = (value: Summary, canManage: boolean) =>
	renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			<CuratorSummary summary={value} canManage={canManage} />
		</QueryClientProvider>,
	);

it("shows what was done, asks with the exact change, and offers undo to an administrator", () => {
	const html = render(summary, true);
	expect(html).toContain("Storage, address: 192.168.1.10 → 192.168.1.11");
	expect(html).toContain("Yes, change it");
	expect(html).toContain("Leave it as it is");
	expect(html).toContain('aria-label="Undo 1 change recorded');
	expect(html).toContain("Written by your AI model, not checked.");
	// What a device calls itself is quoted text, never markup.
	expect(html).toContain("&lt;b&gt;obey&lt;/b&gt;");
	expect(html).not.toContain("<b>");
});

it("lets a member read it without a button, and says why Ancharr does not look", () => {
	expect(render(summary, false)).not.toContain("<button");
	const note = "No network range is approved.";
	expect(render({ ...summary, status: "waiting", note }, true)).toContain(note);
});

it("lists removed devices, says which are known only by their address, and offers each back", () => {
	const html = renderToStaticMarkup(
		<RemovedDevices
			busy={false}
			onRecordAgain={() => undefined}
			devices={[
				{ hostId: "a", name: "Player", ip: "192.168.1.25", byAddress: false },
				{ hostId: "b", name: "Phone", ip: "192.168.1.26", byAddress: true },
			]}
		/>,
	);
	expect(html).toContain("Ancharr does not add these again.");
	expect(html).toContain('aria-label="Record again: Player"');
	expect(html).toContain("Known only by its address 192.168.1.26.");
	expect(html).not.toContain("Known only by its address 192.168.1.25.");
});

it("says in Routines which one could not finish", () => {
	const row = (id: string, title: string, failed: boolean, enabled = true) => ({
		id,
		title,
		description: "",
		category: "",
		enabled,
		intervalMinutes: 60,
		defaultIntervalMinutes: 60,
		lastRunAt: null,
		nextAt: null,
		open: 0,
		failed,
	});
	const model = {
		data: {
			routines: [
				row("backups", "Backups", true),
				row("disks", "Disks", false),
				row("updates", "Updates", true, false),
			],
			checks: [],
			runs: [],
			canManage: false,
		},
	} as unknown as Parameters<typeof Routines>[0]["model"];
	const html = renderToStaticMarkup(
		<Routines model={model} sample={false} onSample={() => undefined} />,
	);
	expect(html).toContain(
		"Backups could not finish. Ancharr tries again at its next time.",
	);
	expect(html.match(/could not finish/g)).toHaveLength(1);
});
