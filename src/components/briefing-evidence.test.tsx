import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
	askWithFinding,
	briefingCaption,
	EvidenceDetails,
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
	// The button names the panel it opens, by an id of its own.
	const panel = /aria-controls="([^"]+)"/.exec(html)?.[1];
	expect(html).toContain(`<div id="${panel}" hidden=""`);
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

it("says when the routines last ran, or that they did not", () => {
	const routines = { enabled: 6, total: 6 };
	expect(briefingCaption({ routines, lastRunAt: null })).toBe(
		"6 of 6 routines on · not run yet · runs locally, no AI key needed",
	);
	expect(
		briefingCaption({ routines, lastRunAt: new Date().toISOString() }),
	).toContain("last run just now");
});
