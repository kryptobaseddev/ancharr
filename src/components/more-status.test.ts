import { expect, it } from "vitest";
import {
	homeRoomsMissingId,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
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

it("says nothing about pages without data", () => {
	expect(moreStatus([], now)).toEqual({});
});

it("counts connections with problems", () => {
	expect(
		moreStatus(
			[
				provider("docker", "docker", { ok: true }),
				provider("plex", "plex", { ok: false }),
				provider("sonarr", "sonarr", { ok: true, at: "2025-12-01T00:00:00Z" }),
			],
			now,
		),
	).toEqual({ connections: "3 connections · 1 failed · 1 out of date" });
});

it("names the rooms Home Assistant lists, and nothing when it lists none", () => {
	const room = (id: string): ReadingItem => ({
		id,
		name: id,
		kind: "room",
		status: "ok",
	});
	const smart = (items: ReadingItem[]) =>
		moreStatus([provider("ha", "home-assistant", { ok: true, items })], now)
			.smart;
	expect(smart([room("a"), room("b")])).toBe("Home Assistant · 2 rooms listed");
	expect(smart([])).toBeUndefined();
	// A line that says the rooms are missing is no room.
	expect(smart([room(homeRoomsMissingId)])).toBeUndefined();
});
