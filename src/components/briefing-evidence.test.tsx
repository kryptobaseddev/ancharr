import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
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

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows a failed first load with retry and replaces it after recovery", () => {
	const retry = vi.fn();
	const onRoutines = () => undefined;
	let view!: ReactTestRenderer;
	act(() => {
		view = create(
			<Briefing
				sample={false}
				canManage={false}
				notice="The briefing could not load. It will retry shortly."
				onRetry={retry}
				onRoutines={onRoutines}
			/>,
		);
	});
	const text = () => JSON.stringify(view.toJSON());
	expect(text()).toContain("The briefing could not load");
	expect(text()).toContain("Try again");
	expect(text()).not.toContain("Loading the briefing");

	act(() => view.root.findByType("button").props.onClick());
	expect(retry).toHaveBeenCalledOnce();

	act(() => {
		view.update(
			<Briefing
				briefing={{
					status: "clear",
					headline: "All clear",
					counts: { critical: 0, warning: 0, info: 0 },
					lastRunAt: null,
					approvals: 0,
					routines: { enabled: 1, total: 1 },
					findings: [],
				}}
				sample={false}
				canManage={false}
				onRoutines={onRoutines}
			/>,
		);
	});
	expect(text()).toContain("All clear");
	expect(text()).not.toContain("The briefing could not load");
	expect(text()).not.toContain("Try again");
	act(() => view.unmount());
});

it("keeps the focused retry control in place through a retry and says how each one ended", () => {
	const retry = vi.fn();
	const failed = "The briefing could not load. It will retry shortly.";
	const trying = "The briefing could not load. Trying again…";
	const loaded = {
		status: "clear",
		headline: "All clear",
		counts: { critical: 0, warning: 0, info: 0 },
		lastRunAt: null,
		approvals: 0,
		routines: { enabled: 1, total: 1 },
		findings: [],
	} satisfies BriefingView;
	// The test renderer has no DOM: these stand in for the page's focus and the two nodes that take it.
	const page = { activeElement: null as unknown };
	const headline = {
		focus: () => {
			page.activeElement = headline;
		},
	};
	const controls: unknown[] = [];
	const card = (props: Partial<Parameters<typeof Briefing>[0]>) => (
		<Briefing
			sample={false}
			canManage={false}
			onRoutines={() => undefined}
			{...props}
		/>
	);
	const mount = (props: Parameters<typeof card>[0]) => {
		let view!: ReactTestRenderer;
		act(() => {
			view = create(card(props), {
				createNodeMock: ({ type }) => {
					if (type === "h2") return headline;
					const control = { ownerDocument: page };
					controls.push(control);
					return control;
				},
			});
		});
		return view;
	};
	const view = mount({ notice: failed, onRetry: retry });
	const text = () => JSON.stringify(view.toJSON());
	const button = view.root.findByType("button");
	const press = () => act(() => button.props.onClick());
	const stillFocused = () => {
		// The same mounted node, never a replacement: a remount would drop keyboard focus.
		expect(view.root.findByType("button")).toBe(button);
		expect(controls).toHaveLength(1);
		expect(page.activeElement).toBe(controls[0]);
	};
	page.activeElement = controls[0];

	press();
	act(() =>
		view.update(card({ notice: trying, onRetry: retry, retrying: true })),
	);
	stillFocused();
	expect(text()).toContain(trying);
	expect(text()).toContain("Trying again…");
	expect(text()).not.toContain("Loading the briefing");
	expect(button.props["aria-busy"]).toBe(true);
	press();
	expect(retry).toHaveBeenCalledOnce();

	// The retry failed too: the failure is back, on the same control.
	act(() => view.update(card({ notice: failed, onRetry: retry })));
	stillFocused();
	expect(text()).toContain(failed);
	expect(text()).not.toContain("Trying again…");
	expect(button.props["aria-busy"]).toBeUndefined();

	press();
	expect(retry).toHaveBeenCalledTimes(2);
	act(() =>
		view.update(card({ notice: trying, onRetry: retry, retrying: true })),
	);
	stillFocused();

	// It loaded: no failure is left on the page, and focus moves to the briefing instead of vanishing.
	act(() => view.update(card({ briefing: loaded })));
	expect(text()).toContain("All clear");
	expect(text()).not.toContain("The briefing could not load");
	expect(text()).not.toContain("again");
	expect(page.activeElement).toBe(headline);
	act(() => view.unmount());

	// Focus that was elsewhere when the briefing arrived is left alone.
	const other = mount({ notice: failed, onRetry: retry });
	page.activeElement = "elsewhere";
	act(() => other.update(card({ briefing: loaded })));
	expect(page.activeElement).toBe("elsewhere");
	act(() => other.unmount());
});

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
