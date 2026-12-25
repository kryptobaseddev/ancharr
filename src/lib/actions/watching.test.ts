import { expect, it } from "vitest";
import { type Change, needsOwner } from "./watching";

const url = "http://192.168.1.20:7878";
const connection = (
	before: typeof radarr | null,
	after: typeof radarr,
): Change => ({ kind: "connection", before, after, taken: ["Plex"] });
const radarr = { driver: "radarr", name: "Radarr", baseUrl: url };
const interval = (before: number | null, after: number | null): Change => ({
	kind: "interval",
	before,
	after,
});
const events = (
	before: Record<string, string[]>,
	after: Record<string, string[]>,
): Change => {
	const list = (from: Record<string, string[]>) =>
		Object.entries(from).map(([id, events]) => ({ id, events }));
	return { kind: "notifications", before: list(before), after: list(after) };
};
const guide = (
	before: [boolean, string | null],
	after: [boolean, string | null],
): Change => {
	const state = ([enabled, outcome]: [boolean, string | null]) => ({
		enabled,
		outcome,
	});
	return { kind: "guide", before: state(before), after: state(after) };
};
const routine = (
	before: [boolean, number],
	after: [boolean, number],
): Change => {
	const state = ([enabled, intervalMinutes]: [boolean, number]) => ({
		enabled,
		intervalMinutes,
	});
	return { kind: "routine", before: state(before), after: state(after) };
};
const check = {
	title: "Full",
	enabled: true,
	severity: "warning",
	match: { kind: "drive" },
	when: { field: "progress", op: "above", value: "80" },
};
const checked = (before: object | null, more: object): Change => ({
	kind: "check",
	before,
	after: { ...check, ...more },
});
const host = {
	id: "nas",
	name: "NAS",
	role: "NAS",
	ip: "192.168.1.20",
	aliasIps: ["10.0.0.2"],
	status: "online",
	url: "http://192.168.1.20",
};
const record = (before: object | null, more: object): Change => ({
	kind: "record",
	before,
	after: { ...host, ...more },
});

it.each<[string, boolean, Change]>([
	["a new connection", false, connection(null, radarr)],
	[
		"a new connection under another service's name",
		true,
		connection(null, { ...radarr, name: " plex" }),
	],
	[
		"another service type at the same address",
		true,
		connection(radarr, { ...radarr, driver: "sonarr" }),
	],
	["a rename", false, connection(radarr, { ...radarr, name: "Movies" })],
	[
		"a rename to another service's name",
		true,
		connection(radarr, { ...radarr, name: "PLEX" }),
	],
	[
		"a connection that already shares a name and keeps it",
		false,
		connection({ ...radarr, name: "Plex" }, { ...radarr, name: "Plex" }),
	],
	[
		"a move to another address",
		true,
		connection(radarr, { ...radarr, baseUrl: "http://192.168.1.21:7878" }),
	],
	[
		"a move to another port",
		true,
		connection(radarr, { ...radarr, baseUrl: "http://192.168.1.20:80" }),
	],
	["checks turned on", false, interval(null, 1440)],
	["checks turned off", true, interval(1440, null)],
	["checks more often", false, interval(60, 15)],
	["checks less often", true, interval(15, 60)],
	["checks as often", false, interval(60, 60)],
	["an event added", false, events({ a: ["x"] }, { a: ["x", "y"] })],
	["an event removed", true, events({ a: ["x", "y"] }, { a: ["x"] })],
	["an event swapped", true, events({ a: ["x"] }, { a: ["y"] })],
	[
		"an event removed from one browser of two",
		true,
		events({ a: ["x"], b: ["x", "y"] }, { a: ["x", "y"], b: ["x"] }),
	],
	[
		"events in another order",
		false,
		events({ a: ["x", "y"] }, { a: ["y", "x"] }),
	],
	["the guide turned on", false, guide([false, "skipped"], [true, null])],
	["the guide turned off", true, guide([true, null], [false, null])],
	["the guide finished", true, guide([true, null], [true, "completed"])],
	["the guide skipped", true, guide([true, null], [true, "skipped"])],
	[
		"only the guide's goals",
		false,
		guide([true, "skipped"], [true, "skipped"]),
	],
	["a routine turned on", false, routine([false, 60], [true, 60])],
	["a routine turned off", true, routine([true, 60], [false, 60])],
	["a routine more often", false, routine([true, 60], [true, 15])],
	["a routine less often", true, routine([true, 60], [true, 360])],
	[
		"a routine turned on but less often",
		true,
		routine([false, 60], [true, 360]),
	],
	["a new check", false, checked(null, {})],
	["a check's title", false, checked(check, { title: "Nearly full" })],
	["a check turned off", true, checked(check, { enabled: false })],
	["a check's severity", true, checked(check, { severity: "info" })],
	["a check's target", true, checked(check, { match: { kind: "device" } })],
	[
		"a check's threshold",
		true,
		checked(check, { when: { ...check.when, value: "99" } }),
	],
	["a new device", false, record(null, {})],
	[
		"a device's name and role",
		false,
		record(host, { name: "Box", role: "PC" }),
	],
	["a device's operating system", false, record(host, { os: "Linux" })],
	["a device's address", true, record(host, { ip: "192.168.1.9" })],
	["a device's aliases", true, record(host, { aliasIps: [] })],
	["a device's link", true, record(host, { url: undefined })],
	["a device's status", true, record(host, { status: "planned" })],
	[
		"a device's status note",
		true,
		record(host, { statusNote: "Off at night" }),
	],
	["a service's port", true, record({ ...host, port: 80 }, { port: 81 })],
	["a service's host", true, record({ ...host, host: "a" }, { host: "b" })],
	["a service's container", true, record(host, { container: "web" })],
	[
		"a service's name",
		false,
		record({ ...host, port: 80 }, { port: 80, name: "x" }),
	],
])("%s waits for the owner: %s", (_name, waits, change) => {
	expect(needsOwner(change)).toBe(waits);
});
