import { expect, it } from "vitest";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { moreStatus } from "./more-status";

const now = Date.parse("2026-01-02T03:05:00Z");
const provider = (
	id: string,
	driver: Provider["driver"],
	reading?: { ok: boolean; at?: string; items?: ReadingItem[] },
) =>
	({
		id,
		driver,
		name: id,
		reading: reading && {
			ok: reading.ok,
			checkedAt: reading.at ?? "2026-01-02T03:00:00Z",
			items: reading.items ?? [],
		},
	}) as unknown as Provider;
/** As the Docker reader saves it: the health, if any, is the status and the state is a label. */
const container = (
	id: string,
	state: string,
	health?: string,
): ReadingItem => ({
	id,
	name: id,
	kind: "container",
	status: health ?? state,
	labels: { state, ...(health && { health }) },
});

it("says nothing about pages without data", () => {
	expect(moreStatus({ devices: 0, services: 0, providers: [], now })).toEqual(
		{},
	);
});

it("counts records, running containers and connections with problems", () => {
	expect(
		moreStatus({
			devices: 1,
			services: 3,
			providers: [
				provider("docker", "docker", {
					ok: true,
					items: [
						container("a", "running"),
						container("b", "running", "healthy"),
						container("c", "running", "unhealthy"),
						container("d", "exited"),
					],
				}),
				provider("plex", "plex", { ok: false }),
				provider("sonarr", "sonarr", { ok: true, at: "2025-12-01T00:00:00Z" }),
			],
			now,
		}),
	).toEqual({
		devices: "1 device recorded",
		services: "3 services recorded",
		containers: "3 of 4 containers running",
		connections: "3 connections · 1 failed · 1 out of date",
	});
});

it("does not state a total when the Docker reading was cut off", () => {
	const items = Array.from({ length: 200 }, (_, i) =>
		container(`c${i}`, i ? "running" : "exited"),
	);
	expect(
		moreStatus({
			devices: 0,
			services: 0,
			providers: [provider("docker", "docker", { ok: true, items })],
			now,
		}).containers,
	).toBe("At least 199 running");
});

it("names the rooms Home Assistant lists, and nothing when it lists none", () => {
	const room = (id: string): ReadingItem => ({
		id,
		name: id,
		kind: "room",
		status: "ok",
	});
	const smart = (items: ReadingItem[]) =>
		moreStatus({
			devices: 0,
			services: 0,
			providers: [provider("ha", "home-assistant", { ok: true, items })],
			now,
		}).smart;
	expect(smart([room("a"), room("b")])).toBe("Home Assistant · 2 rooms listed");
	expect(smart([])).toBeUndefined();
});

it("gives no container count from a failed, old or missing Docker reading", () => {
	for (const reading of [
		undefined,
		{ ok: false },
		{
			ok: true,
			at: "2025-12-01T00:00:00Z",
			items: [container("a", "running")],
		},
	])
		expect(
			moreStatus({
				devices: 0,
				services: 0,
				providers: [provider("docker", "docker", reading)],
				now,
			}).containers,
		).toBeUndefined();
});
