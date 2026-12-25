import { afterEach, expect, it, vi } from "vitest";
import { view } from "./live-setup.fixture";
import {
	mergeView,
	readSetup,
	refusal,
	type SetupEvent,
	sendSetup,
} from "./setup-agent-client";

afterEach(() => vi.unstubAllGlobals());

const event = (seq: number): SetupEvent => ({
	seq,
	type: "note",
	phase: "sweep",
	text: `Event ${seq}`,
	data: {},
	at: "2030-01-01T00:00:00.000Z",
});

function stubFetch(...bodies: unknown[]) {
	const fetch = vi.fn(async (_path: string, _init?: RequestInit) =>
		Response.json(bodies.shift()),
	);
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

it("asks only for events it has not read and keeps the earlier ones", async () => {
	const fetch = stubFetch({
		view: view({ events: [event(3)] }),
		suggestedRange: "192.168.50.0/24",
	});
	const next = await readSetup({
		view: view({ events: [event(1), event(2)] }),
		suggestedRange: null,
		excludedRanges: [],
	});
	expect(fetch.mock.calls[0][0]).toBe("/api/ai/settings?agent&after=2");
	expect(next.view?.events.map((item) => item.seq)).toEqual([1, 2, 3]);
	expect(next.suggestedRange).toBe("192.168.50.0/24");
});

it("reads a new run from its start and pages through a long log", async () => {
	const page = Array.from({ length: 500 }, (_, index) => event(index + 1));
	const other = { id: "44444444-4444-4444-8444-444444444444" };
	const fetch = stubFetch(
		{ view: view({ run: other, events: [] }) },
		{ view: view({ run: other, events: page }) },
		{ view: view({ run: other, events: [event(501)] }) },
	);
	const next = await readSetup({
		view: view({ events: [event(900)] }),
		suggestedRange: null,
		excludedRanges: [],
	});
	expect(fetch.mock.calls.map(([path]) => path)).toEqual([
		"/api/ai/settings?agent&after=900",
		"/api/ai/settings?agent",
		"/api/ai/settings?agent&after=500",
	]);
	expect(next.view?.events).toHaveLength(501);
});

it("rejects a reply it cannot draw", async () => {
	stubFetch({ view: { run: { id: "x" } } });
	await expect(readSetup()).rejects.toThrow("Invalid setup response");
	expect(mergeView(view(), null)).toBeNull();
});

it("posts a key in the body only, never in the address", async () => {
	const fetch = stubFetch({ view: view() });
	await sendSetup({
		op: "credential",
		runId: view().run.id,
		questionId: "q",
		token: "synthetic-key",
	});
	const [path, init] = fetch.mock.calls[0];
	expect(path).not.toContain("synthetic-key");
	expect(init?.method).toBe("POST");
	expect(init?.body).toContain("synthetic-key");
});

it("separates a refusal from a hub that did not answer", async () => {
	expect(await refusal(new TypeError("Failed to fetch"))).toBeNull();
	expect(await refusal(new Error("Invalid setup response"))).toEqual({
		error: "The hub sent an answer this page could not read.",
	});
	expect(
		await refusal(
			Response.json(
				{ error: "Confirm", problem: "wide", cidr: "10.0.0.0/16" },
				{ status: 400 },
			),
		),
	).toEqual({ error: "Confirm", problem: "wide", cidr: "10.0.0.0/16" });
});

it("passes on what the hub is still finishing when a run is stopped", async () => {
	const notice = "Cancelled. A last step is still finishing.";
	stubFetch({ view: view({ run: { status: "cancelled" } }), notice });
	expect(await sendSetup({ op: "cancel", runId: "run" })).toMatchObject({
		notice,
	});
});
