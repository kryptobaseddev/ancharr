import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { sampleArchive } from "./hub-data";
import { Routines } from "./routine-settings";
import {
	type RoutinesData,
	sampleRoutines,
	type useRoutines,
} from "./routines";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	vi.unstubAllGlobals();
});

type Model = ReturnType<typeof useRoutines>;

function mount(node: ReactElement): ReactTestRenderer {
	if (typeof globalThis.HTMLFormElement === "undefined") {
		vi.stubGlobal("HTMLFormElement", class {});
	}
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(node);
	});
	if (!tree) throw new Error("Component did not mount");
	mounted.push(tree);
	return tree;
}

function makeModel(overrides: Partial<Model> = {}): Model {
	return {
		data: undefined,
		loading: false,
		failed: false,
		retrying: false,
		busy: false,
		historyBusy: false,
		notice: "",
		send: vi.fn(async () => true),
		loadMoreCheckups: vi.fn(async () => undefined),
		retry: vi.fn(),
		...overrides,
	};
}

const nowIso = "2026-12-28T12:00:00.000Z";

function fixtureData(canManage: boolean): RoutinesData {
	return {
		canManage,
		briefing: {
			status: "attention",
			headline: "1 warning needs attention",
			counts: { critical: 0, warning: 1, info: 0 },
			findings: [
				{
					fingerprint: "custom:chk-docker:c1",
					routine: "custom",
					severity: "warning",
					title: "Stopped container: plex",
					detail: 'status not equals "running" · Docker',
					subject: { type: "item", id: "c1", name: "plex" },
					source: `Docker check at ${nowIso}`,
					ask: "Check plex?",
				},
			],
			lastRunAt: nowIso,
			approvals: 0,
			routines: { enabled: 2, total: 3 },
		},
		routines: [
			{
				id: "inventory-hygiene",
				title: "Inventory hygiene",
				description: "Keeps the knowledge base clean.",
				category: "hygiene",
				enabled: true,
				intervalMinutes: 360,
				defaultIntervalMinutes: 360,
				lastRunAt: nowIso,
				nextAt: null,
				open: 0,
				failed: false,
			},
			{
				id: "inventory-drift",
				title: "Inventory drift",
				description: "Compares recorded containers with Docker.",
				category: "hygiene",
				enabled: true,
				intervalMinutes: 360,
				defaultIntervalMinutes: 360,
				lastRunAt: null,
				nextAt: null,
				open: 0,
				failed: false,
				prerequisite: {
					label: "Docker connector",
					available: false,
					detail:
						"Connect Docker under Connections to compare running containers with your inventory.",
					drivers: ["docker"],
				},
			},
			{
				id: "custom",
				title: "Custom checks",
				description: "Your own rules over saved readings.",
				category: "custom",
				enabled: true,
				intervalMinutes: 15,
				defaultIntervalMinutes: 15,
				lastRunAt: nowIso,
				nextAt: null,
				open: 1,
				failed: false,
			},
		],
		checks: [
			{
				id: "chk-docker",
				title: "Stopped container",
				severity: "warning",
				enabled: true,
				match: { driver: "docker", kind: "container", name: "plex" },
				when: { field: "status", op: "not-equals", value: "running" },
				open: 1,
				prerequisite: {
					label: "Docker connector",
					available: true,
					detail: "Uses saved Docker connector readings.",
					drivers: ["docker"],
				},
			},
			{
				id: "chk-ha",
				title: "Living room scene check",
				severity: "info",
				enabled: true,
				match: { driver: "home-assistant", kind: "scene" },
				when: { field: "status", op: "not-equals", value: "available" },
				open: 0,
				prerequisite: {
					label: "Home Assistant connection",
					available: false,
					detail:
						"Requires Home Assistant. Connect and check Home Assistant under Connections before running this check.",
					drivers: ["home-assistant"],
				},
			},
		],
		runs: [
			{
				id: 2,
				routine: "custom",
				trigger: "manual",
				startedAt: nowIso,
				durationMs: 14,
				found: 1,
				opened: 1,
				resolved: 0,
				ok: true,
			},
			{
				id: 1,
				routine: "inventory-hygiene",
				trigger: "scheduled",
				startedAt: nowIso,
				durationMs: 9,
				found: 0,
				opened: 0,
				resolved: 0,
				ok: false,
			},
		],
	};
}

describe("Routines management page", () => {
	it("renders truthful loading, error with retry, and empty states", () => {
		const loadingHtml = renderToStaticMarkup(
			<Routines
				model={makeModel({ loading: true })}
				sample={false}
				onSample={() => undefined}
			/>,
		);
		expect(loadingHtml).toContain('aria-busy="true"');
		expect(loadingHtml).toContain("Loading routines");

		const retry = vi.fn();
		const errorTree = mount(
			<Routines
				model={makeModel({ failed: true, retry })}
				sample={false}
				onSample={() => undefined}
			/>,
		);
		const alertSection = errorTree.root.find(
			(node) => node.type === "section" && node.props.role === "alert",
		);
		expect(alertSection).toBeDefined();
		const retryButton = errorTree.root
			.findAllByType("button")
			.find((btn) => btn.children.join("").includes("Retry"));
		expect(retryButton).toBeDefined();
		act(() => retryButton?.props.onClick());
		expect(retry).toHaveBeenCalledTimes(1);

		const emptyData: RoutinesData = {
			...fixtureData(true),
			checks: [],
			runs: [],
		};
		const emptyHtml = renderToStaticMarkup(
			<Routines
				model={makeModel({ data: emptyData })}
				sample={false}
				onSample={() => undefined}
			/>,
		);
		expect(emptyHtml).toContain("No custom checks yet.");
		expect(emptyHtml).toContain("No routine runs recorded yet.");
	});

	it("separates built-in routine cards from custom reading check cards and states integration prerequisites", () => {
		const html = renderToStaticMarkup(
			<Routines
				model={makeModel({ data: fixtureData(true) })}
				sample={false}
				onSample={() => undefined}
				onOpenConnections={() => undefined}
			/>,
		);

		// Built-in section contains deterministic routines, never the "custom" meta-schedule card.
		expect(html).toContain('data-routine-id="inventory-hygiene"');
		expect(html).toContain('data-routine-id="inventory-drift"');
		expect(html).not.toContain('data-routine-id="custom"');
		expect(html).toContain("no AI provider or smart-home hub");

		// Custom checks section contains distinct cards with Home Assistant prerequisite stated clearly.
		expect(html).toContain('data-check-id="chk-docker"');
		expect(html).toContain('data-check-id="chk-ha"');
		expect(html).toContain("Requires: Home Assistant connection");
		expect(html).toContain("Requires: Docker connector");
		expect(html).toContain("Prerequisite missing");
		expect(html).toContain("Open Connections");
	});

	it("enforces member read-only view with zero admin mutation controls", () => {
		const html = renderToStaticMarkup(
			<Routines
				model={makeModel({ data: fixtureData(false) })}
				sample={false}
				onSample={() => undefined}
			/>,
		);

		expect(html).toContain("Read-only access");
		expect(html).toContain("Member view");
		expect(html).toContain("Inventory hygiene");
		expect(html).toContain("Stopped container");
		expect(html).toContain("Living room scene check");
		expect(html).toContain("Run history");

		// Zero admin write controls rendered for member.
		expect(html).not.toContain("New custom check");
		expect(html).not.toContain("Save check");
		expect(html).not.toContain('aria-label="Edit Stopped container"');
		expect(html).not.toContain('aria-label="Delete Stopped container"');
		expect(html).not.toContain('aria-label="Run Stopped container"');
		expect(html).not.toContain('aria-label="Run Inventory hygiene"');
		expect(html).not.toContain('role="switch"');
	});

	it("supports admin edit, enable/disable, run (with fail-closed prerequisite guard), delete, and run-history filtering", async () => {
		const send = vi.fn(async () => true);
		const providers: Provider[] = [
			{
				id: "docker-1",
				driver: "docker",
				name: "Docker",
				baseUrl: "https://docker.example.test",
				updatedAt: nowIso,
				reading: { ok: true, checkedAt: nowIso, detail: "ok", items: [] },
			},
		];
		const tree = mount(
			<Routines
				model={makeModel({ data: fixtureData(true), send })}
				sample={false}
				onSample={() => undefined}
				providers={providers}
			/>,
		);

		// Prerequisite-missing routine & Home Assistant check fail closed (Run button disabled).
		const runDrift = tree.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Run Inventory drift",
		);
		expect(runDrift.props.disabled).toBe(true);

		const runHa = tree.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Run Living room scene check",
		);
		expect(runHa.props.disabled).toBe(true);

		// Runnable Docker check triggers run-check.
		const runDocker = tree.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Run Stopped container",
		);
		expect(runDocker.props.disabled).toBe(false);
		await act(async () => {
			await runDocker.props.onClick();
		});
		expect(send).toHaveBeenCalledWith(
			{ action: "run-check", id: "chk-docker" },
			"Stopped container ran.",
		);

		// Toggle custom check off sends set-check-enabled.
		const dockerSwitch = tree.root.find(
			(node) =>
				node.props["aria-label"] === "Stopped container on" &&
				typeof node.props.onCheckedChange === "function",
		);
		await act(async () => {
			await dockerSwitch.props.onCheckedChange(false);
		});
		expect(send).toHaveBeenCalledWith(
			{ action: "set-check-enabled", id: "chk-docker", enabled: false },
			"Stopped container turned off.",
		);

		// Edit populates the form and submits save-check with the existing id.
		const editDocker = tree.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Edit Stopped container",
		);
		act(() => editDocker.props.onClick());
		const titleInput = tree.root.find(
			(node) => node.type === "input" && node.props.id === "check-title",
		);
		expect(titleInput.props.value).toBe("Stopped container");
		act(() =>
			titleInput.props.onChange({ target: { value: "Stopped media app" } }),
		);
		const form = tree.root.find(
			(node) => node.type === "form" && node.props.id === "custom-check-form",
		);
		await act(async () => {
			await form.props.onSubmit({ preventDefault: () => undefined });
		});
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "save-check",
				id: "chk-docker",
				check: expect.objectContaining({
					title: "Stopped media app",
					severity: "warning",
					enabled: true,
				}),
			}),
			"Stopped media app updated.",
		);

		// Delete sends delete-check.
		const deleteHa = tree.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Delete Living room scene check",
		);
		await act(async () => {
			await deleteHa.props.onClick();
		});
		expect(send).toHaveBeenCalledWith(
			{ action: "delete-check", id: "chk-ha" },
			"Living room scene check deleted.",
		);

		// Run history filters interactively (Failed shows only the failed scheduled run).
		const failedFilter = tree.root
			.findAllByType("button")
			.find((btn) => btn.children.join("").startsWith("Failed ("));
		expect(failedFilter).toBeDefined();
		act(() => failedFilter?.props.onClick());
		expect(failedFilter?.props["aria-pressed"]).toBe(true);
		const runSection = tree.root.find(
			(node) =>
				node.type === "section" &&
				node.props["aria-labelledby"] === "run-history",
		);
		const runItems = runSection.findAllByType("li");
		expect(runItems).toHaveLength(1);
	});

	it("keeps a half-typed check through New, Edit and Cancel", async () => {
		const tree = mount(
			<Routines
				model={makeModel({ data: fixtureData(true) })}
				sample={false}
				onSample={() => undefined}
			/>,
		);
		const field = (id: string) =>
			tree.root.find((node) => node.type === "input" && node.props.id === id);
		const type = (id: string, value: string) =>
			act(() => field(id).props.onChange({ target: { value } }));
		const press = (name: string) =>
			act(() =>
				tree.root
					.findAll(
						(node) =>
							node.type === "button" &&
							(node.props["aria-label"] === name ||
								node.children.join("") === name),
					)[0]
					.props.onClick(),
			);
		const newCheck = () =>
			act(() =>
				tree.root
					.find(
						(node) =>
							node.props.label === "New custom check" &&
							typeof node.props.onClick === "function",
					)
					.props.onClick(),
			);
		type("check-title", "Backup is late");
		type("check-value", "done");
		newCheck();
		expect(field("check-title").props.value).toBe("Backup is late");
		expect(field("check-value").props.value).toBe("done");

		press("Edit Stopped container");
		expect(field("check-title").props.value).toBe("Stopped container");
		type("check-title", "Changed but not saved");
		press("Edit Living room scene check");
		expect(field("check-title").props.value).toBe("Living room scene check");
		press("Edit Stopped container");
		expect(field("check-title").props.value).toBe("Changed but not saved");
		press("Cancel");
		expect(field("check-title").props.value).toBe("Backup is late");
		// Cancel dropped only the edit it was pressed on.
		press("Edit Stopped container");
		expect(field("check-title").props.value).toBe("Stopped container");
		newCheck();
		await act(async () =>
			tree.root
				.findByProps({ id: "custom-check-form" })
				.props.onSubmit({ preventDefault: () => undefined }),
		);
		expect(field("check-title").props.value).toBe("");
	});

	it("says what is wrong with a saved check that is opened and saved again as it is", async () => {
		const data = fixtureData(true);
		data.checks[0].when = { field: "progress", op: "above", value: "high" };
		const page = () => (
			<Routines
				model={makeModel({ data })}
				sample={false}
				onSample={() => undefined}
			/>
		);
		const tree = mount(page());
		act(() =>
			tree.root
				.find(
					(node) =>
						node.type === "button" &&
						node.props["aria-label"] === "Edit Stopped container",
				)
				.props.onClick(),
		);
		await act(async () =>
			tree.root
				.findByProps({ id: "custom-check-form" })
				.props.onSubmit({ preventDefault: () => undefined }),
		);
		// The page is drawn again whenever new readings arrive.
		act(() => tree.update(page()));
		expect(
			tree.root.find((node) => node.type === "p" && node.props.role === "alert")
				.children,
		).toEqual(["Numeric comparisons (above/below) need a number."]);
	});

	it("drops the error of one check form when another is shown or it is corrected", async () => {
		const tree = mount(
			<Routines
				model={makeModel({ data: fixtureData(true) })}
				sample={false}
				onSample={() => undefined}
			/>,
		);
		const alerts = () =>
			tree.root.findAll(
				(node) => node.type === "p" && node.props.role === "alert",
			).length;
		const submit = () =>
			act(async () =>
				tree.root
					.findByProps({ id: "custom-check-form" })
					.props.onSubmit({ preventDefault: () => undefined }),
			);
		const press = (name: string) =>
			act(() =>
				tree.root
					.find(
						(node) =>
							node.type === "button" && node.props["aria-label"] === name,
					)
					.props.onClick(),
			);
		await submit();
		expect(alerts()).toBe(1);
		press("Edit Stopped container");
		expect(alerts()).toBe(0);
		act(() =>
			tree.root
				.find(
					(node) => node.type === "input" && node.props.id === "check-title",
				)
				.props.onChange({ target: { value: "" } }),
		);
		await submit();
		expect(alerts()).toBe(1);
		act(() =>
			tree.root
				.find(
					(node) => node.type === "input" && node.props.id === "check-title",
				)
				.props.onChange({ target: { value: "Fixed" } }),
		);
		expect(alerts()).toBe(0);
	});

	it("says in plain words what the checks read and that two of them use the network", () => {
		const html = renderToStaticMarkup(
			<Routines
				model={makeModel({ data: fixtureData(true) })}
				sample={false}
				onSample={() => undefined}
			/>,
		);
		expect(html).toContain(
			"The device check and the network scan also look at your network, only inside the ranges you allowed in setup.",
		);
		expect(html).not.toMatch(/deterministic|cadence|fail closed/i);
	});

	it("isolates sample mode with labeled fake data only and zero network requests", () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const data = sampleRoutines(sampleArchive, new Date(nowIso));

		expect(data.canManage).toBe(false);
		expect(data.routines.length).toBeGreaterThan(0);
		expect(data.checks.length).toBeGreaterThan(0);
		expect(data.checks.every((check) => check.sample === true)).toBe(true);
		expect(
			data.checks.some(
				(check) =>
					check.match.driver === "home-assistant" &&
					check.prerequisite?.available === false,
			),
		).toBe(true);
		expect(data.runs.length).toBeGreaterThan(0);

		const onSample = vi.fn();
		const send = vi.fn(async () => true);
		const html = renderToStaticMarkup(
			<Routines model={makeModel({ data, send })} sample onSample={onSample} />,
		);

		expect(html).toContain("Sample mode");
		expect(html).toContain("Sample data only");
		expect(html).toContain("Return to my hub");
		expect(html).toContain("Example: Stopped media container");
		expect(html).toContain("Example: Living room scene check");
		expect(html).toContain("Requires: Home Assistant connection");
		expect(html).not.toContain("Save check");
		expect(html).not.toContain("Run all now");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});
});
