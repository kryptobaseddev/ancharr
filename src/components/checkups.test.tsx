import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Checkup } from "#/lib/routines/checkup";
import { CheckupReport, Checkups } from "./checkups";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const at = "2026-12-20T12:00:00.000Z";
const checkup: Checkup = {
	id: "c1",
	startedAt: at,
	status: "attention",
	headline: "1 warning · 1 of 2 sources not fully covered",
	counts: { critical: 0, warning: 1, info: 0 },
	coverage: [
		{
			area: "connection",
			name: "NAS",
			state: "stale",
			checkedAt: at,
			detail: "Reading is out of date.",
			providerId: "nas",
		},
		{
			area: "docker",
			name: "Docker",
			state: "not-covered",
			checkedAt: null,
			detail: "No Docker connection is set up.",
		},
	],
	findings: [
		{
			fingerprint: "f",
			routine: "storage-capacity",
			severity: "warning",
			title: "Media is 90% full",
			detail: "Threshold 85%",
			seenAt: at,
			evidence: [
				{
					name: "NAS",
					checkedAt: at,
					freshness: "Reading is out of date",
					providerId: "nas",
				},
			],
			confidence: "low",
			unknowns: ["NAS: reading is out of date."],
			remediation: "Review what uses the space.",
		},
	],
	omittedFindings: 0,
};

it("shows evidence, confidence, gaps and a next step for the owner to review", () => {
	const html = renderToStaticMarkup(<CheckupReport checkup={checkup} />);
	for (const text of [
		'href="#connections/nas"',
		"Severity: warning",
		"Confidence: low",
		"Not known: NAS: reading is out of date.",
		"Suggested next step, for you to review: Review what uses the space.",
		"Out of date",
		"Not covered",
		"No evidence.",
	])
		expect(html).toContain(text);
	expect(
		renderToStaticMarkup(
			<CheckupReport checkup={{ ...checkup, findings: [] }} />,
		),
	).toContain("No findings in the sources that were covered.");
});

it("offers the run to an administrator only and lists dated checkups", () => {
	const { id, startedAt, status, headline } = checkup;
	const model = {
		data: { review: { checkups: [{ id, startedAt, status, headline }] } },
		busy: false,
	} as unknown as Parameters<typeof Checkups>[0]["model"];
	const admin = renderToStaticMarkup(<Checkups model={model} manage />);
	expect(admin).toContain("Run a checkup");
	const working = renderToStaticMarkup(
		<Checkups model={{ ...model, busy: true }} manage />,
	);
	// A disabled button would lose the keyboard focus while the checkup runs.
	expect(working).toContain('aria-disabled="true"');
	expect(working).not.toContain('disabled=""');
	expect(admin).toContain(`dateTime="${at}"`);
	expect(admin).toContain(headline);
	expect(
		renderToStaticMarkup(<Checkups model={model} manage={false} />),
	).not.toContain("Run a checkup");
});

// Links saved before the Review page existed say "routines/".
it("discloses a partial history and loads its next page on request", () => {
	const loadMoreCheckups = vi.fn();
	const model = {
		data: { review: { checkups: [], checkupsCursor: "next-page" } },
		busy: false,
		historyBusy: false,
		loadMoreCheckups,
	} as unknown as Parameters<typeof Checkups>[0]["model"];
	let mounted: ReturnType<typeof create> | undefined;
	act(() => {
		mounted = create(<Checkups model={model} manage={false} />);
	});
	if (!mounted) throw new Error("The checkups did not mount");
	const tree = mounted;
	onTestFinished(() => {
		act(() => {
			tree.unmount();
		});
	});
	expect(JSON.stringify(tree.toJSON())).toContain("More saved history");
	const button = tree.root
		.findAllByType("button")
		.find((entry) => entry.props.children === "Load older checkups");
	if (!button) throw new Error("The older-history button is missing");
	act(() => {
		button.props.onClick();
	});
	expect(loadMoreCheckups).toHaveBeenCalledOnce();
});

it.each([
	"#review/old",
	"#routines/old",
])("opens the older checkup that %s names, with a way to close it", (hash) => {
	vi.stubGlobal("window", { location: { hash } });
	onTestFinished(() => {
		vi.unstubAllGlobals();
	});
	const model = {
		data: { review: { checkups: [] } },
		busy: false,
	} as unknown as Parameters<typeof Checkups>[0]["model"];
	const html = renderToStaticMarkup(<Checkups model={model} manage={false} />);
	expect(html).toContain('aria-label="Close the older checkup"');
	expect(html).toContain("Loading checkup");
});
