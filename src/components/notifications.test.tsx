import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { NotificationCenter } from "#/components/notifications";
import { PushSettings } from "#/components/push-settings";
import { setOnlineStatusForTests } from "#/lib/offline-status";
import { PUSH_EVENT_LABELS, PUSH_EVENTS } from "#/lib/push";
import * as pushClient from "#/lib/push-client";
import { certificateWarnDays } from "#/lib/routines/catalog";
import type { BriefingFinding } from "./briefing";
import type { DesktopPage, NavAccess } from "./hub-navigation";
import { type RoutineRow, type RoutinesData, sampleRoutines } from "./routines";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const adminAccess: NavAccess = {
	sample: false,
	signedIn: true,
	isAdmin: true,
};
const memberAccess: NavAccess = { ...adminAccess, isAdmin: false };
const sampleAccess: NavAccess = {
	sample: true,
	signedIn: false,
	isAdmin: false,
};
const noop = () => undefined;
const mounted: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	setOnlineStatusForTests(undefined);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function finding({
	severity,
	title,
	firstSeen = "2026-12-27T15:00:00.000Z",
	routine = "connection-health",
	type = "provider",
}: Pick<BriefingFinding, "severity" | "title"> & {
	firstSeen?: string;
	routine?: BriefingFinding["routine"];
	type?: BriefingFinding["subject"]["type"];
}): BriefingFinding {
	return {
		fingerprint: `${routine}:${type}:${title}`,
		routine,
		severity,
		title,
		firstSeen,
		detail: `${title} detail`,
		subject: { type, id: `synthetic-${type}`, name: "Synthetic subject" },
		source: "Synthetic saved reading",
		ask: "Synthetic question",
	};
}

const defaultFindings = [
	finding({ severity: "info", title: "Synthetic note" }),
	finding({ severity: "critical", title: "Synthetic connection failed" }),
	finding({ severity: "warning", title: "Synthetic service degraded" }),
];

const defaultRules: RoutineRow[] = [
	{
		id: "connection-health",
		title: "Connection health",
		description: "Synthetic connection rule",
		category: "health",
		enabled: true,
		intervalMinutes: 15,
		defaultIntervalMinutes: 15,
		lastRunAt: "2026-12-27T16:00:00.000Z",
		nextAt: null,
		open: 1,
	},
	{
		id: "storage-capacity",
		title: "Storage capacity",
		description: "Synthetic storage rule",
		category: "storage",
		enabled: true,
		intervalMinutes: 60,
		defaultIntervalMinutes: 60,
		lastRunAt: "2026-12-27T16:00:00.000Z",
		nextAt: null,
		open: 0,
	},
	{
		id: "device-check",
		title: "Device check",
		description: "Synthetic device rule",
		category: "health",
		enabled: false,
		intervalMinutes: 360,
		defaultIntervalMinutes: 60,
		lastRunAt: null,
		nextAt: null,
		open: 0,
	},
];

function data({
	findings = defaultFindings,
	storage = [],
	canManage = true,
	routines = defaultRules,
}: Partial<Pick<RoutinesData, "canManage">> & {
	findings?: BriefingFinding[];
	storage?: string[];
	routines?: RoutineRow[];
} = {}): RoutinesData {
	return {
		briefing: {
			status: findings.length ? "attention" : "clear",
			headline: "Synthetic briefing",
			counts: {
				critical: findings.filter((item) => item.severity === "critical")
					.length,
				warning: findings.filter((item) => item.severity === "warning").length,
				info: findings.filter((item) => item.severity === "info").length,
			},
			findings,
			storage,
			lastRunAt: "2026-12-27T16:00:00.000Z",
			approvals: 0,
			routines: {
				enabled: routines.filter((routine) => routine.enabled).length,
				total: routines.length,
			},
		},
		routines,
		checks: [],
		runs: [],
		canManage,
	};
}

function view({
	model = { data: data(), failed: false },
	sample = false,
	access = adminAccess,
	onNavigate = noop,
	onClose = noop,
}: {
	model?: { data: RoutinesData | undefined; failed: boolean };
	sample?: boolean;
	access?: NavAccess;
	onNavigate?: (page: DesktopPage) => void;
	onClose?: () => void;
} = {}): ReactElement {
	return (
		<NotificationCenter
			model={model}
			sample={sample}
			access={access}
			onNavigate={onNavigate}
			onClose={onClose}
		/>
	);
}

function mount(node: ReactElement): ReactTestRenderer {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(node);
	});
	if (!tree) throw new Error("Notification center did not mount");
	mounted.push(tree);
	return tree;
}

it("lists real findings by severity and storage as a separate current notice", () => {
	const html = renderToStaticMarkup(
		view({
			model: {
				data: data({ storage: ["Synthetic pool is degraded"] }),
				failed: false,
			},
		}),
	);

	expect(html.indexOf("Synthetic connection failed")).toBeLessThan(
		html.indexOf("Synthetic service degraded"),
	);
	expect(html.indexOf("Synthetic service degraded")).toBeLessThan(
		html.indexOf("Synthetic note"),
	);
	expect(html).toContain("Critical");
	expect(html).toContain("Warning");
	expect(html).toContain("Note");
	expect(html).toContain("First seen");
	expect(html).toContain("2026-12-27T15:00:00.000Z");
	expect(html.match(/notification-open/g)).toHaveLength(4);
	const storageHtml = html.slice(
		html.indexOf("Current storage notices"),
		html.indexOf("Alert rules"),
	);
	expect(storageHtml).toContain("Synthetic pool is degraded");
	expect(storageHtml).toContain("Open Overview");
	expect(storageHtml).not.toContain("Warning");
	expect(storageHtml).not.toContain("Critical");
	expect(storageHtml).not.toContain("First seen");
	expect(html).not.toContain("North Shore");
});

it("derives cadence, disabled state, and storage limits without inventing certificate rules", () => {
	const html = renderToStaticMarkup(view());

	expect(html).toContain("Connection health");
	expect(html).toContain("Failed connections and reported service problems");
	expect(html).toContain("Every 15 minutes");
	expect(html).toContain("Storage capacity");
	expect(html).toContain("Warning at 85%");
	expect(html).toContain("Critical at 95%");
	expect(html).toContain("Every hour");
	expect(html).toContain(">Off</p>");
	expect(html).not.toContain("Certificate expiry");
	expect(html).not.toContain("14 days before");
	expect(html).not.toContain("After 2 min");
});

it("says when a connection's certificate is reported, with the numbers the check uses", () => {
	const rule: RoutineRow = {
		...defaultRules[0],
		id: "device-check",
		title: "Device check",
	};
	const html = renderToStaticMarkup(
		view({ model: { data: data({ routines: [rule] }), failed: false } }),
	);
	expect(html).toContain(
		`${certificateWarnDays.unrenewed} days before it ends, or ${certificateWarnDays.renewed} days if it was renewed before`,
	);
});

it("puts push setup before the long lists and keeps both lists", () => {
	for (const sample of [false, true]) {
		const html = renderToStaticMarkup(
			view(sample ? { sample, access: sampleAccess } : {}),
		);
		const order = [
			"This device",
			sample ? "Push alerts" : "Enable notifications",
			"Keep in-app alerts only",
			"Synthetic connection failed",
			"Synthetic note",
			"Alert rules",
			"Every 15 minutes",
		].map((text) => html.indexOf(text));
		expect(order).not.toContain(-1);
		expect(order).toEqual([...order].sort((a, b) => a - b));
	}
});

it("closes with Done", () => {
	const onClose = vi.fn();
	const tree = mount(view({ onClose }));
	const done = tree.root
		.findAllByType("button")
		.find((button) => button.props.children === "Done");
	act(() => done?.props.onClick());
	expect(onClose).toHaveBeenCalledOnce();
});

it("closes the dialog and navigates to the accessible handling page", () => {
	const onClose = vi.fn();
	const onNavigate = vi.fn();
	const tree = mount(view({ onClose, onNavigate }));
	const link = tree.root
		.findAllByType("button")
		.find(
			(button) =>
				button.props["aria-label"] ===
				"Open Connections: Synthetic connection failed",
		);
	if (!link) throw new Error("Missing synthetic finding link");

	act(() => link.props.onClick());

	expect(onClose).toHaveBeenCalledOnce();
	expect(onNavigate).toHaveBeenCalledOnce();
	expect(onNavigate).toHaveBeenCalledWith("connections");
	expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(
		onNavigate.mock.invocationCallOrder[0],
	);
});

it("uses Routines for a member's connection finding instead of exposing admin navigation", () => {
	const html = renderToStaticMarkup(
		view({
			model: { data: data({ canManage: false }), failed: false },
			access: memberAccess,
		}),
	);

	expect(html).toContain("Member access");
	expect(html).toContain("read-only");
	expect(html).toContain("Open Routines: Synthetic connection failed");
	expect(html).not.toContain("Open Connections: Synthetic connection failed");
});

it("distinguishes loading and failed activity", () => {
	const loading = renderToStaticMarkup(
		view({ model: { data: undefined, failed: false } }),
	);
	const failed = renderToStaticMarkup(
		view({ model: { data: undefined, failed: true } }),
	);

	expect(loading).toContain("Loading notification activity…");
	expect(loading).toContain('aria-busy="true"');
	expect(failed).toContain(
		"Notification activity could not load. Refresh to try again.",
	);
	expect(failed).toContain('role="alert"');
	expect(failed).not.toContain("Loading notification activity");
});

it("says when the shown activity could not be refreshed", () => {
	const html = renderToStaticMarkup(
		view({ model: { data: data(), failed: true } }),
	);
	expect(html).toContain("Could not refresh");
	expect(html).toContain("Synthetic connection failed");
	expect(renderToStaticMarkup(view())).not.toContain("Could not refresh");
});

it("says that checks are not running, with and without open findings", () => {
	const down = "Automatic checks are not running. Restart Ancharr.";
	const html = (findings: BriefingFinding[]) => {
		const model = data({ findings });
		model.briefing.headline = down;
		if (!findings.length) model.briefing.status = "unchecked";
		return renderToStaticMarkup(
			view({ model: { data: model, failed: false } }),
		);
	};
	expect(html(defaultFindings)).toContain(down);
	expect(html([])).toContain(down);
	expect(html([])).not.toContain("nothing to check yet");
	expect(html([])).not.toContain("Nothing needs you");
});

it("marks what was acknowledged and links a check that could not run to Routines", () => {
	const stopped = {
		...finding({
			severity: "warning",
			title: "The routines could not run",
			routine: "stalled-downloads",
		}),
		subject: { type: "host" as const, id: "ancharr-checks", name: "Ancharr" },
		acknowledged: true,
	};
	const html = renderToStaticMarkup(
		view({ model: { data: data({ findings: [stopped] }), failed: false } }),
	);
	expect(html).toContain("Acknowledged");
	expect(html).toContain("Open Routines: The routines could not run");
});

it("distinguishes offline cached activity from an offline empty state", () => {
	setOnlineStatusForTests(false);
	const cached = renderToStaticMarkup(view());
	const empty = renderToStaticMarkup(
		view({ model: { data: undefined, failed: true } }),
	);

	expect(cached).toContain("Offline · Showing the last loaded activity.");
	expect(cached).toContain("Synthetic connection failed");
	expect(empty).toContain(
		"Offline · Notification activity will load when you reconnect.",
	);
	expect(empty).toContain("Reconnect to load notification activity.");
	expect(empty).not.toContain("Notification activity could not load");
});

it("marks sample activity and never loads push state or sends finding text to it", () => {
	const sampleData = sampleRoutines(
		{ version: 1, inventory: {}, facts: [] },
		new Date("2026-12-27T16:00:00.000Z"),
	);
	expect(sampleData.briefing.findings.length).toBeGreaterThan(0);
	expect(
		sampleData.briefing.findings.every((item) => item.firstSeen === undefined),
	).toBe(true);
	const fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
	mount(
		view({
			model: { data: sampleData, failed: false },
			sample: true,
			access: sampleAccess,
		}),
	);
	const html = renderToStaticMarkup(
		view({
			model: { data: sampleData, failed: false },
			sample: true,
			access: sampleAccess,
		}),
	);

	expect(html).toContain("Sample activity · Example records only");
	expect(html).toContain("First-seen times are not retained.");
	expect(html).toContain("First seen time not recorded");
	expect(html).toContain("In-app activity");
	expect(html).toContain("Always on");
	expect(html).toContain("Enable push from your private hub on this device.");
	expect(html).toContain("Keep in-app alerts only");
	expect(html).not.toContain("Enable notifications");
	expect(html).not.toContain("Member access");
	expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps finding text out of the push controls and preserves an empty activity state", () => {
	const withFinding = renderToStaticMarkup(view());
	const push = withFinding.slice(
		withFinding.indexOf("Push notifications"),
		withFinding.indexOf('id="notification-activity"'),
	);
	expect(push).toContain("Enable notifications");
	expect(push).not.toContain("Synthetic connection failed");
	expect(push).not.toContain("Synthetic pool");

	const empty = renderToStaticMarkup(
		view({ model: { data: data({ findings: [] }), failed: false } }),
	);
	expect(empty).toContain("Nothing needs you right now");
	expect(empty).not.toContain('aria-label="Open findings"');
});

it("shows synthetic enabled push separately from always-on in-app activity", async () => {
	vi.spyOn(pushClient, "pushAvailability").mockReturnValue({ supported: true });
	const load = vi.spyOn(pushClient, "loadCurrentPushState").mockResolvedValue({
		subscription: null,
		record: {
			endpoint: "https://push.example.test/synthetic",
			events: ["service-status"],
		},
	});
	const tree = mount(view());
	await act(async () => undefined);
	const html = JSON.stringify(tree.toJSON());

	expect(html).toContain("In-app activity");
	expect(html).toContain("Always on");
	expect(html).toContain("Enabled");
	expect(html).toContain("Send test notification");
	expect(html).toContain("Turn off notifications");
	expect(load).toHaveBeenCalledOnce();
});

it("keeps the existing account push settings independent of the center callback", () => {
	const html = renderToStaticMarkup(<PushSettings />);

	expect(html).toContain("Push notifications");
	expect(html).toContain('aria-busy="true"');
	expect(html).toContain("Enable notifications");
	expect(html).toContain("Using an iPhone or iPad?");
	expect(html).toContain("iOS or iPadOS 16.4 or later");
	expect(html).toContain("Add to Home Screen");
	expect(html).not.toContain("Keep in-app alerts only");
});

function checkboxFor(tree: ReactTestRenderer, label: string) {
	const found = tree.root
		.findAllByType("label")
		.find((item) => item.children.includes(label));
	if (!found) throw new Error(`Missing checkbox label: ${label}`);
	return found.findByType("input");
}

function buttonContaining(tree: ReactTestRenderer, text: string) {
	const found = tree.root
		.findAllByType("button")
		.find((item) => item.children.includes(text));
	if (!found) throw new Error(`Missing button: ${text}`);
	return found;
}

it("hides admin-only push controls for members and prevents enabling them on subscribe or preference updates", async () => {
	const endpoint = "https://push.example.test/synthetic-member";
	vi.spyOn(pushClient, "pushAvailability").mockReturnValue({ supported: true });
	vi.spyOn(pushClient, "loadCurrentPushState").mockResolvedValueOnce({
		subscription: null,
		record: undefined,
	});
	const subscribe = vi
		.spyOn(pushClient, "subscribeCurrentBrowser")
		.mockResolvedValue({
			endpoint,
			events: ["service-status", "media-activity"],
		});

	const enableTree = mount(
		view({
			model: { data: data({ canManage: false }), failed: false },
			access: memberAccess,
		}),
	);
	await act(async () => undefined);
	await act(async () => {
		await buttonContaining(enableTree, "Enable notifications").props.onClick();
	});

	expect(subscribe).toHaveBeenCalledWith(["service-status", "media-activity"]);
	const enabledLabels = enableTree.root
		.findAllByType("label")
		.map((item) =>
			item.children
				.filter((child): child is string => typeof child === "string")
				.join(""),
		);
	expect(enabledLabels).toEqual([
		PUSH_EVENT_LABELS["service-status"],
		PUSH_EVENT_LABELS["media-activity"],
	]);
	const enabledJson = JSON.stringify(enableTree.toJSON());
	expect(enabledJson).not.toContain(PUSH_EVENT_LABELS["action-status"]);
	expect(enabledJson).not.toContain(PUSH_EVENT_LABELS["new-device"]);

	// Even when an existing subscription still carries admin-only events, member UI hides and strips them.
	vi.spyOn(pushClient, "loadCurrentPushState").mockResolvedValueOnce({
		subscription: null,
		record: {
			endpoint,
			events: ["service-status", "action-status", "new-device"],
		},
	});
	const save = vi.spyOn(pushClient, "savePushEvents").mockResolvedValue();

	const prefTree = mount(
		view({
			model: { data: data({ canManage: false }), failed: false },
			access: memberAccess,
		}),
	);
	await act(async () => undefined);

	const checkboxes = prefTree.root.findAllByType("input");
	expect(checkboxes).toHaveLength(2);
	expect(
		checkboxFor(prefTree, PUSH_EVENT_LABELS["service-status"]).props.checked,
	).toBe(true);
	expect(
		checkboxFor(prefTree, PUSH_EVENT_LABELS["media-activity"]).props.checked,
	).toBe(false);
	const prefJson = JSON.stringify(prefTree.toJSON());
	expect(prefJson).not.toContain(PUSH_EVENT_LABELS["action-status"]);
	expect(prefJson).not.toContain(PUSH_EVENT_LABELS["new-device"]);

	await act(async () => {
		await checkboxFor(
			prefTree,
			PUSH_EVENT_LABELS["media-activity"],
		).props.onChange({ target: { checked: true } });
	});
	expect(save).toHaveBeenLastCalledWith(endpoint, [
		"service-status",
		"media-activity",
	]);

	await act(async () => {
		await checkboxFor(
			prefTree,
			PUSH_EVENT_LABELS["service-status"],
		).props.onChange({ target: { checked: false } });
	});
	expect(save).toHaveBeenLastCalledWith(endpoint, ["media-activity"]);
});

it("preserves all push controls and event toggles for administrators", async () => {
	const endpoint = "https://push.example.test/synthetic-admin";
	vi.spyOn(pushClient, "pushAvailability").mockReturnValue({ supported: true });
	vi.spyOn(pushClient, "loadCurrentPushState").mockResolvedValueOnce({
		subscription: null,
		record: undefined,
	});
	const subscribe = vi
		.spyOn(pushClient, "subscribeCurrentBrowser")
		.mockResolvedValue({
			endpoint,
			events: ["service-status", "media-activity", "action-status"],
		});
	const save = vi.spyOn(pushClient, "savePushEvents").mockResolvedValue();

	const tree = mount(view({ access: adminAccess }));
	await act(async () => undefined);
	await act(async () => {
		await buttonContaining(tree, "Enable notifications").props.onClick();
	});

	expect(subscribe).toHaveBeenCalledWith([
		"service-status",
		"media-activity",
		"action-status",
	]);
	expect(tree.root.findAllByType("input")).toHaveLength(PUSH_EVENTS.length);
	for (const event of PUSH_EVENTS) {
		expect(
			checkboxFor(tree, PUSH_EVENT_LABELS[event]).props.checked,
			event,
		).toBe(event !== "new-device");
	}

	await act(async () => {
		await checkboxFor(tree, PUSH_EVENT_LABELS["new-device"]).props.onChange({
			target: { checked: true },
		});
	});
	expect(save).toHaveBeenLastCalledWith(endpoint, [
		"service-status",
		"media-activity",
		"action-status",
		"new-device",
	]);

	await act(async () => {
		await checkboxFor(tree, PUSH_EVENT_LABELS["action-status"]).props.onChange({
			target: { checked: false },
		});
	});
	expect(save).toHaveBeenLastCalledWith(endpoint, [
		"service-status",
		"media-activity",
		"new-device",
	]);
});

it("fails closed in standalone PushSettings when isAdmin is omitted", async () => {
	const endpoint = "https://push.example.test/synthetic-default";
	vi.spyOn(pushClient, "pushAvailability").mockReturnValue({ supported: true });
	vi.spyOn(pushClient, "loadCurrentPushState").mockResolvedValueOnce({
		subscription: null,
		record: {
			endpoint,
			events: ["service-status", "action-status", "new-device"],
		},
	});
	const save = vi.spyOn(pushClient, "savePushEvents").mockResolvedValue();

	const tree = mount(<PushSettings />);
	await act(async () => undefined);

	expect(tree.root.findAllByType("input")).toHaveLength(2);
	const html = JSON.stringify(tree.toJSON());
	expect(html).not.toContain(PUSH_EVENT_LABELS["action-status"]);
	expect(html).not.toContain(PUSH_EVENT_LABELS["new-device"]);

	await act(async () => {
		await checkboxFor(tree, PUSH_EVENT_LABELS["media-activity"]).props.onChange(
			{ target: { checked: true } },
		);
	});
	expect(save).toHaveBeenCalledWith(endpoint, [
		"service-status",
		"media-activity",
	]);
});
