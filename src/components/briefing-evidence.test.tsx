import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
	askWithFinding,
	Briefing,
	type BriefingView,
	briefingCaption,
	EvidenceDetails,
	emptyBriefingText,
	FindingEvidencePanel,
} from "./briefing";

const evidence = {
	finding: {
		fingerprint: "f1",
		routine: "stalled-downloads",
		severity: "warning",
		title: "t",
		status: "open",
		firstSeen: "",
		lastSeen: "",
	},
	sources: [
		{
			providerId: "d",
			name: "Downloads",
			driver: "sabnzbd",
			freshness: "Working",
		},
	],
	observed: {
		kind: "transfer",
		name: "Example Film",
		status: "Stalled",
		progress: 42,
	},
	links: [
		{
			type: "service",
			id: "downloads",
			name: "Downloads",
			certainty: "exact",
			reason: "Recorded at the connection's address (192.0.2.10:8080)",
		},
	],
	notes: [
		{
			slug: "stalled-download-example-film",
			title: "Stalled download: Example Film",
		},
	],
	unknowns: ["No matching request was found in other saved readings."],
} as const;

it("loads nothing until the owner asks for evidence", () => {
	const load = vi.fn();
	const html = renderToStaticMarkup(
		<FindingEvidencePanel fingerprint="f1" load={load} />,
	);
	expect(html).toContain("Show evidence");
	expect(html).toContain('aria-expanded="false"');
	expect(load).not.toHaveBeenCalled();
});

it("shows source, freshness, what was reported, links with certainty, unknowns and notes", () => {
	const html = renderToStaticMarkup(
		<EvidenceDetails evidence={evidence as never} />,
	);
	for (const text of [
		"Downloads · Working",
		"Example Film · Stalled · 42%",
		"Exact:",
		"Recorded at the connection&#x27;s address (192.0.2.10:8080)",
		"No matching request was found in other saved readings.",
		"Stalled download: Example Film",
	])
		expect(html).toContain(text);
});

it("says plainly when nothing is linked or unknown, and names the finding on Ask", () => {
	const html = renderToStaticMarkup(
		<EvidenceDetails
			evidence={
				{
					...evidence,
					sources: [],
					links: [],
					unknowns: [],
					notes: [],
					observed: undefined,
				} as never
			}
		/>,
	);
	expect(html).toContain("Saved inventory and journal");
	expect(html).toContain("Nothing in the inventory");
	expect(html).toContain("Nothing noted");
	expect(html).not.toContain("Recorded notes");
	expect(askWithFinding({ ask: "Why?", fingerprint: "f1" })).toBe(
		"Why? (Finding f1)",
	);
});

it("never says checked or watching before anything was checked, and says so plainly after a clean run", () => {
	const routines = { enabled: 6, total: 6 };
	expect(briefingCaption({ routines, lastRunAt: null })).toBe(
		"6 of 6 routines on · not run yet · runs locally, no AI key needed",
	);
	expect(
		briefingCaption({ routines, lastRunAt: new Date().toISOString() }),
	).toContain("last run just now");
	const neverRun = emptyBriefingText({ status: "unchecked", lastRunAt: null });
	const nothingToCheck = emptyBriefingText({
		status: "unchecked",
		lastRunAt: new Date().toISOString(),
	});
	for (const text of [neverRun, nothingToCheck]) {
		expect(text).not.toMatch(/Nothing needs you|keep watching|checked/i);
	}
	expect(nothingToCheck).toContain("Connect a source or add a device");
	expect(
		emptyBriefingText({ status: "clear", lastRunAt: new Date().toISOString() }),
	).toContain("The last run found no problems");
});

it("links a note about a server that is not checked to its card, for those who may change it", () => {
	const note = (code: string, canManage: boolean) =>
		renderToStaticMarkup(
			<Briefing
				briefing={{
					status: "clear",
					headline: "All clear",
					counts: { critical: 0, warning: 0, info: 1 },
					lastRunAt: null,
					approvals: 0,
					routines: { enabled: 1, total: 1 },
					findings: [
						{
							fingerprint: `stale-checks:provider:dns-1:${code}`,
							routine: "stale-checks",
							severity: "info",
							title: "Old DNS was last checked 2 days ago",
							detail: "",
							subject: { type: "provider", id: "dns-1", name: "Old DNS" },
							source: "Old DNS",
							ask: "",
						},
					],
				}}
				sample={false}
				canManage={canManage}
				onRoutines={() => undefined}
			/>,
		);
	expect(note("no-schedule", true)).toContain('href="#connections/dns-1"');
	expect(note("no-schedule", false)).not.toContain("#connections");
	expect(note("overdue", true)).not.toContain("#connections");
});

it("hides finding Ask for members while keeping Routines and evidence, and keeps Ask for admin and sample", () => {
	const briefing: BriefingView = {
		status: "attention",
		headline: "1 warning needs attention",
		counts: { critical: 0, warning: 1, info: 0 },
		lastRunAt: "2030-01-01T00:00:00.000Z",
		approvals: 0,
		routines: { enabled: 6, total: 6 },
		findings: [
			{
				fingerprint: "stalled-downloads:item:dl-1:stuck",
				routine: "stalled-downloads",
				severity: "warning",
				title: "Example Film is stalled",
				detail: "42% done · Downloads",
				subject: { type: "item", id: "dl-1", name: "Example Film" },
				source: "Downloads check at 2030-01-01T00:00:00.000Z",
				ask: 'The download "Example Film" in Downloads is stalled. What are the usual causes?',
			},
		],
	};
	const noop = () => undefined;

	const member = renderToStaticMarkup(
		<Briefing
			briefing={briefing}
			sample={false}
			canManage={false}
			onRoutines={noop}
		/>,
	);
	expect(member).toContain("Routines");
	expect(member).toContain("Show evidence");
	expect(member).not.toContain(
		'aria-label="Ask about Example Film is stalled"',
	);
	expect(member).not.toContain("finding-actions");
	expect(member).not.toContain("Got it");

	const admin = renderToStaticMarkup(
		<Briefing
			briefing={briefing}
			sample={false}
			canManage
			onAsk={noop}
			onRun={noop}
			onAcknowledge={noop}
			onRoutines={noop}
		/>,
	);
	expect(admin).toContain("Routines");
	expect(admin).toContain("Show evidence");
	expect(admin).toContain('aria-label="Ask about Example Film is stalled"');
	expect(admin).toContain("Got it");

	const sample = renderToStaticMarkup(
		<Briefing
			briefing={briefing}
			sample
			canManage={false}
			onAsk={noop}
			onRoutines={noop}
		/>,
	);
	expect(sample).toContain("Routines");
	expect(sample).toContain('aria-label="Ask about Example Film is stalled"');
	expect(sample).not.toContain("Show evidence");
	expect(sample).not.toContain("Got it");
});
