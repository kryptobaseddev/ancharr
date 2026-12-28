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
const container = (id: string, status: string): ReadingItem => ({
	id,
	name: id,
	kind: "container",
	status,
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
					items: [container("a", "running"), container("b", "exited")],
				}),
				provider("plex", "plex", { ok: false }),
				provider("sonarr", "sonarr", { ok: true, at: "2025-12-01T00:00:00Z" }),
			],
			now,
		}),
	).toEqual({
		devices: "1 device recorded",
		services: "3 services recorded",
		containers: "1 of 2 containers running",
		connections: "3 connections · 1 failed · 1 out of date",
	});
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
