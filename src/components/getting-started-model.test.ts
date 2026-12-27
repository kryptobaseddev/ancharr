import { afterEach, expect, it, vi } from "vitest";
import {
	exitWizard,
	parseWizardSnapshot,
	readWizard,
	resumeWizard,
	saveWizardGoals,
	shouldAutoOpenWelcome,
} from "./getting-started-model";
import { resolveHubLocation } from "./hub-navigation";

function json(body: unknown) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

afterEach(() => vi.unstubAllGlobals());

it("reads per-admin goals and outcomes while retaining the legacy response", async () => {
	const fetchMock = vi
		.fn()
		.mockResolvedValueOnce(
			json({
				enabled: true,
				goals: ["media", "ai"],
				outcome: "skipped",
				updatedAt: "2030-01-01T00:00:00Z",
			}),
		)
		.mockResolvedValueOnce(json({ enabled: true }));
	vi.stubGlobal("fetch", fetchMock);
	await expect(readWizard()).resolves.toEqual({
		enabled: true,
		goals: ["media", "ai"],
		outcome: "skipped",
		updatedAt: "2030-01-01T00:00:00Z",
		serverBacked: true,
	});
	await expect(readWizard()).resolves.toEqual({
		enabled: true,
		goals: [],
		outcome: null,
		updatedAt: null,
		serverBacked: false,
	});
	expect(() => parseWizardSnapshot({ enabled: "yes" })).toThrow(
		"Invalid setup response",
	);
});

it("posts selected goals and deliberate resume with mocked responses", async () => {
	const fetchMock = vi.fn().mockImplementation(async (_path, init) => {
		const update = JSON.parse(String(init?.body));
		return json({
			...update,
			enabled: update.enabled ?? true,
			goals: update.goals ?? ["infrastructure"],
			outcome: null,
			updatedAt: "2030-01-01T00:00:00Z",
		});
	});
	vi.stubGlobal("fetch", fetchMock);
	await saveWizardGoals(["infrastructure", "smart"]);
	expect(fetchMock).toHaveBeenLastCalledWith(
		"/api/setup?wizard",
		expect.objectContaining({
			method: "POST",
			body: JSON.stringify({ goals: ["infrastructure", "smart"] }),
		}),
	);
	await resumeWizard();
	expect(fetchMock).toHaveBeenLastCalledWith(
		"/api/setup?wizard",
		expect.objectContaining({
			method: "POST",
			body: JSON.stringify({ enabled: true }),
		}),
	);
});

it("distinguishes skipped and completed exits with a legacy fallback", async () => {
	const fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
	for (const outcome of ["skipped", "completed"] as const) {
		fetchMock.mockResolvedValueOnce(
			json({ enabled: false, goals: ["ai"], outcome, updatedAt: null }),
		);
		await exitWizard(outcome, true);
		expect(fetchMock).toHaveBeenLastCalledWith(
			"/api/setup?wizard",
			expect.objectContaining({
				body: JSON.stringify({ enabled: false, outcome }),
			}),
		);
	}
	fetchMock.mockResolvedValueOnce(json({ enabled: false }));
	await exitWizard("skipped", false);
	expect(fetchMock).toHaveBeenLastCalledWith(
		"/api/setup?wizard",
		expect.objectContaining({ body: JSON.stringify({ enabled: false }) }),
	);
});

it("auto-opens welcome only on fresh or overview entry and respects deep links and per-admin outcome", () => {
	const open = { enabled: true, outcome: null } as const;
	expect(shouldAutoOpenWelcome(open, "")).toBe(true);
	expect(shouldAutoOpenWelcome(open, "#")).toBe(true);
	expect(shouldAutoOpenWelcome(open, "#overview")).toBe(true);
	expect(
		shouldAutoOpenWelcome(
			open,
			resolveHubLocation({ pathname: "/", hash: "", search: "" }),
		),
	).toBe(true);
	expect(
		shouldAutoOpenWelcome(
			open,
			resolveHubLocation({
				pathname: "/devices/nas",
				hash: "",
				search: "",
			}),
		),
	).toBe(false);
	for (const hash of [
		"#welcome",
		"#network-setup",
		"#connections",
		"#devices",
		"#devices/nas",
		"#knowledge",
		"#ai",
		"#admin",
		"#routines",
	]) {
		expect(shouldAutoOpenWelcome(open, hash)).toBe(false);
	}
	expect(shouldAutoOpenWelcome({ enabled: true, outcome: "skipped" }, "")).toBe(
		false,
	);
	expect(
		shouldAutoOpenWelcome({ enabled: true, outcome: "completed" }, "#overview"),
	).toBe(false);
	expect(shouldAutoOpenWelcome({ enabled: false, outcome: null }, "")).toBe(
		false,
	);
});
