import { describe, expect, it } from "vitest";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { swapAddress } from "./change.server";
import { compare, isWatched, movedTo } from "./drift";
import { nightSlot, quietSlot } from "./schedule";
import {
	foldLook,
	isBlind,
	isSilent,
	type Look,
	type SeenPort,
	type Sighting,
	withoutFuture,
} from "./sightings";
import type { Conclusion } from "./topology.server";
import {
	findProblems,
	trackBackupDates,
	trackBackups,
	trackConclusions,
	trackStorage,
	type WorkflowInput,
} from "./workflows";

const t0 = Date.parse("2026-06-01T08:00:00.000Z");
const at = (minutes: number) => new Date(t0 + minutes * 60_000);
const web: SeenPort = {
	service: "grafana",
	driver: null,
	name: "Grafana",
	confidence: 0.9,
	scheme: "https",
	tlsKey: "a".repeat(64),
	proven: true,
};

function look(
	minutes: number,
	answers: Record<string, Record<number, SeenPort>>,
	unanswered: string[] = [],
	complete = true,
): Look {
	return {
		at: at(minutes),
		complete,
		finished: new Set(complete ? [...Object.keys(answers), ...unanswered] : []),
		tried: () => new Set([80, 443, 3000]),
		answered: new Set(Object.keys(answers)),
		unanswered: new Set(unanswered),
		seen: new Map(
			Object.entries(answers).map(([ip, ports]) => [
				ip,
				{
					names: [],
					observations: [],
					ports: new Map(
						Object.entries(ports).map(([port, seen]) => [Number(port), seen]),
					),
				},
			]),
		),
	};
}

function rowsAfter(...looks: Look[]): Map<string, Sighting> {
	const rows = new Map<string, Sighting>();
	for (const one of looks)
		for (const row of foldLook(rows, one)) rows.set(row.ip, row);
	return rows;
}

const ip = "192.168.1.20";
const base = {
	archive: {
		version: 1 as const,
		inventory: {
			hosts: [{ id: "box", name: "Box", role: "Server", ip }],
			services: [
				{
					id: "charts",
					name: "Charts",
					category: "Monitoring",
					host: "box",
					ip,
					port: 443,
					url: `https://${ip}`,
				},
			],
		},
		facts: [],
	},
	allows: (ip: string) => ip.startsWith("192.168.1."),
	declined: () => false,
	watch: new Map(),
	connected: new Set<string>(),
	removed: [],
};

it("calls something silent only after three finished looks over ten minutes", () => {
	const up = look(0, { [ip]: { 443: web } });
	const miss = (minutes: number, complete = true) =>
		look(minutes, {}, [ip], complete);
	const silent = (rows: Map<string, Sighting>, minutes: number) =>
		isSilent(rows.get(ip) as Sighting, at(minutes));
	expect(silent(rowsAfter(up, miss(60)), 60)).toBe(false);
	expect(silent(rowsAfter(up, miss(60), miss(61), miss(62)), 62)).toBe(false);
	expect(silent(rowsAfter(up, miss(60), miss(65), miss(71)), 71)).toBe(true);
	// A look that was cut short proves nothing about what it did not reach.
	expect(
		silent(
			rowsAfter(up, miss(60, false), miss(65, false), miss(71, false)),
			71,
		),
	).toBe(false);
	expect(silent(rowsAfter(up, miss(60), miss(65), up), 71)).toBe(false);
	// An address that never answered is not a device that went away.
	expect(rowsAfter(miss(0)).size).toBe(0);
});

it("knows a device that is often off from one that is always on", () => {
	const often = Array.from({ length: 30 }, (_, n) =>
		n % 3 ? look(n * 60, { [ip]: { 443: web } }) : look(n * 60, {}, [ip]),
	);
	const always = Array.from({ length: 30 }, (_, n) =>
		look(n * 60, { [ip]: { 443: web } }),
	);
	const watched = (
		rows: Map<string, Sighting>,
		host: object = {},
		more: object = {},
	) =>
		isWatched({ ...base.archive.inventory.hosts[0], ...host }, rows.get(ip), {
			...base,
			...more,
		});
	// A phone is never expected to be on, however often it answers, unless the owner says so.
	expect(watched(rowsAfter(...always), { name: "Anna's iPhone" })).toBe(false);
	expect(
		watched(
			rowsAfter(...often),
			{ name: "Anna's iPhone" },
			{ watch: new Map([["box", "yes"]]) },
		),
	).toBe(true);
	expect(watched(rowsAfter(...always), { id: "other" })).toBe(false);
	expect(watched(rowsAfter(...often))).toBe(false);
	expect(watched(rowsAfter(...always))).toBe(true);
});

it("is cut off only when the router and most of the usual devices go silent together", () => {
	const ips = [1, 2, 3, 4].map((n) => `192.168.1.${n}`);
	const [router, ...devices] = ips;
	const strangers = Array.from(
		{ length: 20 },
		(_, n) => `192.168.1.${100 + n}`,
	);
	const everyone = Object.fromEntries(
		[...ips, ...strangers].map((one) => [one, {}]),
	);
	const rows = rowsAfter(look(0, everyone));
	const only = (...up: string[]) =>
		look(
			60,
			Object.fromEntries(up.map((one) => [one, {}])),
			[...ips, ...strangers].filter((one) => !up.includes(one)),
		);
	const blind = (one: Look, gateway?: string) =>
		isBlind(rows, one, new Set(devices), gateway);
	expect(blind(only(), router)).toBe(true);
	expect(blind(only(devices[0]), router)).toBe(true);
	expect(blind(only(devices[0], devices[1]), router)).toBe(false);
	// An access point died, or one host dropped twenty addresses: the router still answers.
	expect(blind(only(router), router)).toBe(false);
	expect(blind(only(router, ...devices), router)).toBe(false);
	// Without a router to ask, all of at least three.
	expect(blind(only(), undefined)).toBe(true);
	expect(blind(only(devices[0]), undefined)).toBe(false);
	expect(isBlind(rows, only(), new Set(devices.slice(1)), undefined)).toBe(
		false,
	);
});

it("counts silence while cut off from its true start", () => {
	const up = look(0, { [ip]: { 443: web } });
	let rows = rowsAfter(up);
	for (const minutes of [60, 65, 70])
		for (const row of foldLook(rows, look(minutes, {}, [ip]), true))
			rows = new Map(rows).set(row.ip, row);
	expect(rows.get(ip)).toMatchObject({ misses: 0, streak: 0 });
	const [row] = foldLook(rows, look(75, {}, [ip]));
	expect(row).toMatchObject({ misses: 4, missedSince: at(60).toISOString() });
});

describe("a certificate key at several addresses", () => {
	const [first, second, third] = [ip, "192.168.1.21", "192.168.1.22"];
	const here = { 443: web };
	const gone = (minutes: number, ...ips: string[]) =>
		[0, 6, 12].map((more) => look(minutes + more, {}, ips));
	const moved = (rows: Map<string, Sighting>, from: string, to: string) => {
		const [before, now] = [rows.get(from), rows.get(to)];
		if (!before || !now) throw new Error("not seen");
		return movedTo(before, [now], rows);
	};

	it("follows a device to a new address and back", () => {
		const there = [
			look(0, { [first]: here }),
			...gone(60, first),
			look(80, { [second]: here }, [first]),
		];
		expect(moved(rowsAfter(...there), first, second)).toMatchObject({
			sure: true,
		});
		const back = rowsAfter(
			...there,
			...gone(200, second),
			look(220, { [first]: here }, [second]),
		);
		expect(moved(back, second, first)).toMatchObject({ sure: true });
	});

	it("follows it back when the first look there reads no key, and from before the update", () => {
		const there = [
			look(0, { [first]: here }),
			...gone(60, first),
			look(80, { [second]: here }, [first]),
		];
		const noKey = { 443: { ...web, service: null, tlsKey: null } };
		const slow = [
			look(220, { [first]: noKey }, [second]),
			look(250, { [first]: here }, [second]),
		];
		const back = rowsAfter(...there, ...gone(200, second), ...slow);
		expect(moved(back, second, first)).toMatchObject({ sure: true });
		// Rows of an older version do not say since when they show the key.
		const old = rowsAfter(...there, ...gone(200, second), slow[1]);
		for (const row of old.values()) delete row.ports[443].keySince;
		for (const row of foldLook(old, look(280, { [first]: here }, [second])))
			old.set(row.ip, row);
		expect(old.get(first)?.ports[443].copied).toBeUndefined();
	});

	it("remembers that two devices had it, also after one was forgotten", () => {
		const rows = rowsAfter(
			look(0, { [first]: here, [second]: here }),
			look(30, { [first]: here, [second]: here }),
			...gone(60, first, second),
		);
		rows.delete(second);
		for (const row of foldLook(rows, look(80, { [third]: here }, [first])))
			rows.set(row.ip, row);
		expect(moved(rows, first, third)).toBeNull();
	});

	it("counts it as held where it still waits to be believed", () => {
		const own = { 443: { ...web, tlsKey: "b".repeat(64) } };
		const rows = rowsAfter(
			look(0, { [first]: here, [second]: own }),
			...gone(60, first).map((one) => ({
				...one,
				answered: new Set([second]),
			})),
			look(80, { [second]: here }, [first]),
			look(90, { [third]: here }, [first]),
		);
		expect(rows.get(second)?.ports[443].nextKey?.value).toBe(web.tlsKey);
		expect(moved(rows, first, third)).toBeNull();
	});

	it("marks both addresses, and never one that only comes back", () => {
		const both = { [first]: here, [second]: here };
		expect(rowsAfter(look(0, both)).get(first)?.ports[443].copied).toBe(
			undefined,
		);
		const rows = rowsAfter(look(0, both), look(30, both));
		for (const at of [first, second])
			expect(rows.get(at)?.ports[443].copied).toBe(true);
		// It goes with the key to the next address.
		for (const row of foldLook(rows, look(60, { [third]: here })))
			rows.set(row.ip, row);
		expect(rows.get(third)?.ports[443].copied).toBe(true);
		const alone = rowsAfter(
			look(0, { [first]: here }),
			...gone(60, first),
			look(80, { [first]: here }),
		);
		expect(alone.get(first)?.ports[443].copied).toBeUndefined();
	});
});

it("does not trust times from the future", () => {
	const rows = rowsAfter(look(9000, { [ip]: { 443: web } }));
	const row = withoutFuture(rows.get(ip) as Sighting, at(10));
	expect(row.firstSeen).toBe(at(10).toISOString());
	expect(row.ports[443].keySeen).toBe(at(10).toISOString());
});

it("believes a different service or certificate key only when a second look agrees", () => {
	const other = {
		...web,
		service: "jellyfin" as const,
		name: "Jellyfin",
		tlsKey: "b".repeat(64),
	};
	const kinds = (minutes: number, ...looks: Look[]) =>
		compare({ ...base, sightings: rowsAfter(...looks), now: at(minutes) }).map(
			({ kind }) => kind,
		);
	const first = look(0, { [ip]: { 443: web } });
	const changed = (minutes: number) => look(minutes, { [ip]: { 443: other } });
	expect(kinds(60, first, changed(60))).toEqual([]);
	expect(kinds(120, first, changed(60), changed(120))).toEqual([
		"changed-key",
		"changed-service",
	]);
	expect(kinds(180, first, changed(60), first, changed(180))).toEqual([]);
	// Outside the allowed ranges nothing is compared.
	expect(
		compare({
			...base,
			allows: () => false,
			sightings: rowsAfter(first, changed(60), changed(120)),
			now: at(120),
		}),
	).toEqual([]);
});

describe("services known by a name behind one proxy", () => {
	const caddy: SeenPort = {
		service: "caddy",
		driver: null,
		name: "Caddy",
		confidence: 0.85,
		scheme: "https",
		tlsKey: null,
	};
	const named = (id: string) => ({
		id,
		name: id,
		category: "Media",
		ip,
		port: 443,
		url: `https://${id}.home.lan`,
		domain: `${id}.home.lan`,
	});
	const names = ["films", "notes", "photos"].map(named);
	const proxy = {
		host: "box",
		...named("proxy"),
		url: `https://${ip}`,
		domain: undefined,
	};
	const drift = (services: object[], minutes: number, ...looks: Look[]) =>
		compare({
			...base,
			archive: {
				...base.archive,
				inventory: { ...base.archive.inventory, services: services as never },
			},
			sightings: rowsAfter(...looks),
			now: at(minutes),
		});
	const seen = (minutes: number, port: SeenPort) =>
		look(minutes, { [ip]: { 443: port, 3000: web } });

	it("never takes a change of the proxy for a change of a service", () => {
		const npm = { ...caddy, service: "npm" as const, name: "NPM" };
		const looks = [seen(0, caddy), seen(60, npm), seen(120, npm)];
		const changed = (services: object[]) =>
			drift(services, 120, ...looks).filter(
				({ kind }) => kind === "changed-service",
			);
		expect(changed(names)).toEqual([]);
		expect(changed([...names, proxy])).toMatchObject([{ serviceId: "proxy" }]);
	});

	it("reports a silent proxy once, with every name behind it", () => {
		const gone = (m: number) => look(m, { [ip]: { 3000: web } });
		const looks = [seen(0, caddy), gone(10), gone(20), gone(30)];
		const down = (services: object[]) =>
			drift(services, 30, ...looks).filter(
				({ kind }) => kind === "service-down",
			);
		expect(down([...names, proxy])).toMatchObject([
			{ serviceId: "proxy", also: ["films", "notes", "photos"] },
		]);
		expect(down(names)).toMatchObject([
			{ serviceId: "films", also: ["notes", "photos"] },
		]);
	});

	it("records the proxy as a service of its own, and no service twice", () => {
		const added = (services: object[], port: SeenPort) =>
			drift(services, 60, seen(0, port), seen(60, port)).filter(
				(d) => d.kind === "new-service" && d.port === 443,
			);
		expect(added(names, caddy)).toHaveLength(1);
		expect(added([...names, proxy], caddy)).toEqual([]);
		// An app that answers on its own port and has a name as well.
		const jellyfin = {
			...caddy,
			service: "jellyfin" as const,
			name: "Jellyfin",
		};
		expect(added([named("films")], jellyfin)).toEqual([]);
		// With a device of its own it is compared like any other.
		const own = { ...named("films"), host: "box" };
		expect(added([own], jellyfin)).toEqual([]);
		const next = [seen(0, jellyfin), seen(60, web), seen(120, web)];
		expect(
			drift([own], 120, ...next).filter((d) => d.kind === "changed-service"),
		).toMatchObject([{ serviceId: "films" }]);
	});
});

it("calls it a move only when one new address proves to be the same device, for half an hour", () => {
	const to = "192.168.1.44";
	const moved = (sightings: Map<string, Sighting>, minutes = 95) =>
		compare({ ...base, sightings, now: at(minutes) }).flatMap((d) =>
			d.kind === "moved" ? [[d.to, d.taken, d.sure]] : [],
		);
	const gone = (answers: Record<string, Record<number, SeenPort>>) =>
		[60, 65, 71, 95].map((m) => look(m, answers, [ip]));
	const first = look(0, { [ip]: { 443: web } });
	const there = rowsAfter(first, ...gone({ [to]: { 443: web } }));
	expect(moved(there)).toEqual([[to, false, true]]);
	// The key alone, or with a mere title, may be a restored backup.
	for (const less of [{ service: null }, { proven: false }])
		expect(
			moved(rowsAfter(first, ...gone({ [to]: { 443: { ...web, ...less } } }))),
		).toEqual([[to, false, false]]);
	// A wildcard or a factory certificate may be on several machines.
	const wild = { ...web, shared: true };
	expect(
		moved(
			rowsAfter(
				look(0, { [ip]: { 443: wild } }),
				...gone({ [to]: { 443: wild } }),
			),
		),
	).toEqual([]);
	expect(
		moved(rowsAfter(first, ...gone({ [to]: { 443: web } }).slice(0, 3)), 71),
	).toEqual([]);
	expect(
		moved(
			rowsAfter(
				first,
				...gone({ [to]: { 443: { ...web, tlsKey: "c".repeat(64) } } }),
			),
		),
	).toEqual([]);
	// A wildcard certificate on two devices identifies neither.
	expect(
		moved(
			rowsAfter(
				first,
				...gone({ [to]: { 443: web }, "192.168.1.45": { 443: web } }),
			),
		),
	).toEqual([]);
	// It was there before the old address went silent, so it is another device.
	const both = look(0, { [ip]: { 443: web }, [to]: { 443: web } });
	expect(moved(rowsAfter(both, ...gone({ [to]: { 443: web } })))).toEqual([]);
});

it("follows a device whose old address was given to another one", () => {
	const to = "192.168.1.44";
	const phone: SeenPort = { ...web, service: null, tlsKey: "d".repeat(64) };
	const run = (old: Record<number, SeenPort>, now: Record<number, SeenPort>) =>
		compare({
			...base,
			sightings: rowsAfter(
				look(0, { [ip]: { 443: web } }),
				...[60, 65, 71, 95].map((m) => look(m, { [ip]: old, [to]: now })),
			),
			now: at(95),
		}).map((d) => [d.kind, "taken" in d && d.taken]);
	expect(run({ 443: phone }, { 443: web })).toEqual([["moved", true]]);
	expect(run({}, { 443: web })).toEqual([["moved", true]]);
	// Both show the key: a shared certificate, not a move.
	expect(run({ 443: web }, { 443: web }).map(([kind]) => kind)).toEqual([
		"new-device",
	]);
});

describe("a MAC address as proof of a move", () => {
	const to = "192.168.1.44";
	const mac = "a4:ae:11:00:00:01";
	const plain: SeenPort = { ...web, tlsKey: null, scheme: "http" };
	const minutes = [60, 65, 71, 95];
	const moves = (
		now: Record<
			string,
			{ mac?: string; at?: number; addresses?: string[]; leased?: true }
		>,
		{
			old = null as Record<number, SeenPort> | null,
			there = { 443: plain } as Record<number, SeenPort>,
			others = {} as Record<string, Record<number, SeenPort>>,
			first = plain,
			own = mac,
		} = {},
	) =>
		compare({
			...base,
			sightings: rowsAfter(
				look(0, { [ip]: { 443: first }, ...others }),
				...minutes.map((m) =>
					look(
						m,
						{ ...(old && { [ip]: old }), [to]: there, ...others },
						old ? [] : [ip],
					),
				),
			),
			macs: {
				recorded: new Map([["box", own]]),
				now: new Map(
					Object.entries(now).map(([place, seen]) => [
						place,
						{
							mac,
							addresses: [to, ip],
							...seen,
							at: at(seen.at ?? 70).toISOString(),
						},
					]),
				),
			},
			now: at(95),
		}).flatMap((d) =>
			d.kind === "moved" ? [[d.to, d.by, d.sure, d.taken]] : [],
		);

	it("follows it, and is sure only when a service proves it as well", () => {
		expect(moves({ [to]: {} })).toEqual([[to, "mac", true, false]]);
		expect(moves({ [to]: {} }, { there: {} })).toEqual([
			[to, "mac", false, false],
		]);
		// It had a certificate key that is missing now, so the owner decides.
		expect(moves({ [to]: {} }, { first: web })).toEqual([
			[to, "mac", false, false],
		]);
		expect(moves({})).toEqual([]);
		expect(moves({ [to]: { mac: "a4:ae:11:00:00:02" } })).toEqual([]);
	});

	it("does not believe a sighting from before anything answered there", () => {
		expect(moves({ [to]: { at: 30 } })).toEqual([]);
		// A lease comes before the first answer, but not before it left its old address.
		expect(moves({ [to]: { at: 30, leased: true } })).toEqual([
			// It says who the address is kept for, not who answers: a stranger can run the same service.
			[to, "mac", false, false],
		]);
		expect(moves({ [to]: { leased: true } })).toEqual([
			[to, "mac", false, false],
		]);
		expect(moves({ [to]: { at: -1, leased: true } })).toEqual([]);
	});

	it("needs another device at the old address when that still answers", () => {
		const old = { 80: { ...plain, service: null } };
		const other = { mac: "da:a1:19:00:00:01" };
		expect(moves({ [to]: {}, [ip]: other }, { old })).toEqual([
			[to, "mac", true, true],
		]);
		// One device with two addresses did not move.
		expect(moves({ [to]: {} }, { old })).toEqual([]);
	});

	it("takes no MAC address that answers at a third address, as behind a repeater", () => {
		const third = "192.168.1.45";
		const now = { [to]: { addresses: [to, ip, third] } };
		expect(moves(now)).toHaveLength(1);
		expect(moves(now, { others: { [third]: {} } })).toEqual([]);
	});
});

it("says it could not tell when only a name speaks for the new address", () => {
	const to = "192.168.1.44";
	const plain = { ...web, tlsKey: null, scheme: "http" as const };
	const named = (one: Look, ...ips: string[]): Look => {
		for (const each of ips) one.seen.get(each)?.names.push("box.lan");
		return one;
	};
	const sightings = rowsAfter(
		named(look(0, { [ip]: { 443: plain } }), ip),
		...[60, 65, 71, 95].map((m) =>
			named(look(m, { [ip]: {}, [to]: { 443: plain } }), to),
		),
	);
	expect(
		compare({ ...base, sightings, now: at(95) }).map(({ kind }) => kind),
	).toEqual(["unclear"]);
});

it("says an address only once in a sentence, whatever a device is called", () => {
	const at20 = `the device with Grafana at ${ip}`;
	const drift = [
		{
			kind: "silent",
			key: "a",
			hostId: "box",
			ip,
			since: at(0).toISOString(),
			usuallyOn: true,
			maybeMoved: null,
			to: null,
		},
		{
			kind: "silent",
			key: "b",
			hostId: "box",
			ip,
			since: at(0).toISOString(),
			usuallyOn: true,
			maybeMoved: "sure",
			to: "192.168.1.44",
		},
		{
			kind: "service-down",
			also: [],
			key: "c",
			serviceId: "charts",
			hostId: "box",
			ip,
			port: 443,
			since: at(0).toISOString(),
			usuallyOn: true,
			allGone: false,
		},
		{
			kind: "moved",
			key: "d",
			hostId: "box",
			from: ip,
			to: "192.168.1.44",
			proof: "",
			by: "key",
			sure: true,
			taken: false,
			usuallyOn: true,
		},
		{ kind: "unclear", key: "e", hostId: "box", ip, to: "192.168.1.44" },
		{ kind: "returned", key: "f", hostId: "box", ip },
	] as WorkflowInput["drift"];
	const { hosts, services } = base.archive.inventory;
	for (const [device, service] of [
		[at20, `Grafana at ${ip}:443`],
		["Box", "Charts"],
	])
		for (const { finding } of findProblems({
			...quiet,
			archive: {
				...base.archive,
				inventory: {
					hosts: [{ ...hosts[0], name: device }],
					services: [{ ...services[0], name: service }],
				},
			},
			drift,
		}))
			for (const text of [finding.title, finding.detail, finding.ask])
				for (const one of text.split(/(?<=[.?]) /))
					expect(one.split(ip).length - 1, one).toBeLessThanOrEqual(1);
});

function provider(
	id: string,
	items: ReadingItem[],
	baseUrl = "http://192.168.1.20:3000",
): Provider {
	return {
		id,
		driver: "docker",
		name: id,
		baseUrl,
		updatedAt: at(0).toISOString(),
		reading: { ok: true, checkedAt: at(0).toISOString(), detail: "", items },
	};
}
const volume = (progress: number) => [
	provider("nas", [
		{ id: "v1", name: "Media", kind: "drive", status: "Ready", progress },
	]),
];

it("forecasts a volume that fills within a month, from a week of growth", () => {
	const days = (values: number[]) =>
		values.reduce(
			(state, used, n) =>
				trackStorage(
					state.history,
					volume(used),
					`2026-06-${String(n + 1).padStart(2, "0")}`,
					85,
				),
			{ history: {}, forecasts: [] } as ReturnType<typeof trackStorage>,
		);
	expect(days([60, 62, 64, 66, 68, 70, 72]).forecasts).toEqual([]);
	expect(days([60, 62, 64, 66, 68, 70, 72, 74]).forecasts).toEqual([
		expect.objectContaining({ used: 74, grown: 14, over: 7, daysLeft: 13 }),
	]);
	expect(days([60, 60, 60, 61, 61, 61, 61, 61]).forecasts).toEqual([]);
	// From here on the storage routine reports it.
	expect(days([70, 72, 75, 77, 79, 81, 84, 88]).forecasts).toEqual([]);
});

it("reports a backup tool that failed or should be running, never one that did its work", () => {
	const box = (name: string, detail: string) => [
		provider("docker", [
			{ id: "c1", name, kind: "container", status: "exited", detail },
		]),
	];
	const seen = (name: string, ...details: string[]) => {
		let state = trackBackups({}, [], at(0));
		for (const [n, detail] of details.entries())
			state = trackBackups(state.since, box(name, detail), at(n * 750));
		return state.stopped.map(({ exit }) => exit);
	};
	const fine = [
		"Exited (0) 1 minute ago",
		"Exited (0) 12 hours ago",
		"Exited (0) 1 hour ago",
	];
	expect(seen("restic-nightly", ...fine)).toEqual([]);
	expect(
		seen("restic-nightly", ...fine.map((d) => d.replace("(0)", "(1)"))),
	).toEqual([1]);
	expect(seen("duplicati", ...fine)).toEqual([null]);
	expect(seen("restic-nightly", "Created", "Created", "Created")).toEqual([]);
	expect(seen("web", ...fine)).toEqual([]);
});

const conclusion = (more: Partial<Conclusion> = {}): Conclusion => ({
	id: "route:1",
	topic: "route",
	code: "route-error",
	severity: "problem",
	basis: "observed",
	confidence: 0.9,
	evidence: [],
	summary: "The proxy reports an error for one of its routes.",
	names: [{ untrusted: true, text: "films.home.test", truncated: false }],
	subject: { ip },
	...more,
});
const quiet: WorkflowInput = {
	now: at(100),
	archive: base.archive,
	providers: [],
	drift: [],
	lastLook: at(100),
	cutOff: null,
	searchNote: () => "",
	unfinished: null,
	moreNew: 0,
	conclusions: [],
	forecasts: [],
	stoppedBackups: [],
	lateBackups: [],
	neverSeen: [],
	leftBehind: [],
	recent: [],
};

describe("backup dates", () => {
	const perDay = 24 * 60;
	const iso = (days: number | null | undefined) =>
		days == null ? null : at(days * perDay).toISOString();
	type Known = [success: number | null, attempt?: number];
	/** One look, all in days: when, then the last success and attempt, or no answer. */
	type Seen = [now: number, ...known: Known] | [now: number, "down"];
	const sonarr = (now: number, known: Known | "down" | "none") => {
		const connection = provider("sonarr", []);
		if (!connection.reading) throw new Error("no reading");
		connection.reading.checkedAt = at(now * perDay).toISOString();
		if (known === "down") connection.reading.ok = false;
		else if (known !== "none")
			connection.reading.backups = [
				{
					name: "System backup",
					lastSuccessAt: iso(known[0]),
					lastAttemptAt: iso(known[1]),
				},
			];
		return connection;
	};
	const watch = (...looks: Seen[]) => {
		let state = trackBackupDates({}, []);
		for (const [now, success, attempt] of looks)
			state = trackBackupDates(state.history, [
				sonarr(now, success === "down" ? success : [success, attempt]),
			]);
		return state;
	};
	const late = (...looks: Seen[]) => watch(...looks).late.length;
	const daily: Seen[] = [
		[0, 0],
		[1, 1],
		[2, 2],
	];
	const weekly: Seen[] = [
		[0, 0],
		[7, 7],
		[14, 14],
	];

	it("waits eight days while the usual gap is unknown, then three times that gap", () => {
		expect(late([8, 0])).toBe(0);
		expect(late([8.1, 0])).toBe(1);
		expect(late(...daily, [5, 2])).toBe(0);
		expect(late(...daily, [5.1, 2])).toBe(1);
		expect(late(...weekly, [35, 14])).toBe(0);
		expect(late(...weekly, [35.1, 14])).toBe(1);
		// The next backup ends it.
		expect(late(...weekly, [35.1, 14], [36, 36])).toBe(0);
	});

	it("does not take a few extra backups for the usual gap, and learns it from frequent ones", () => {
		expect(late([1, 1], [1.1, 1.1], [1.2, 1.2], [9, 1.2])).toBe(0);
		expect(late([0, 0], [7, 7], [8, 8], [9, 9], [16, 9])).toBe(0);
		const often = Array.from(
			{ length: 9 },
			(_, n): Seen => [n * 0.25, n * 0.25],
		);
		expect(late(...often, [3.4, 2])).toBe(0);
		expect(late(...often, [3.6, 2])).toBe(1);
	});

	it("counts the age up to the check, so a connection nobody checks is not a late backup", () => {
		let state = trackBackupDates({}, [sonarr(0.1, [0])]);
		// Weeks later the saved reading is still the same one.
		for (let n = 0; n < 3; n++)
			state = trackBackupDates(state.history, [sonarr(0.1, [0])]);
		expect(state.late).toEqual([]);
	});

	it("reports a failed attempt once it cannot be running any more, and keeps it over the next one", () => {
		expect(late([2, 1, 2])).toBe(0);
		expect(late([2.4, 1, 2])).toBe(0);
		expect(late([2.5, 1, 2])).toBe(1);
		expect(late([2.9, 1.5, 2.4])).toBe(0);
		// The next attempt starts. It has not succeeded yet.
		expect(late([2.5, 1, 2], [3, 1, 3])).toBe(1);
		expect(late([2.5, 1, 2], [3, 1, 3], [3.1, 3.05, 3])).toBe(0);
	});

	it("neither warns about an unknown date nor takes it for a backup", () => {
		expect(late([100, null, 99])).toBe(0);
		const open: Seen[] = [[9, 0]];
		expect(late(...open)).toBe(1);
		expect(late(...open, [10, "down"])).toBe(1);
		expect(late(...open, [10, null])).toBe(1);
		// The newest file was deleted, or the clock of the service went back.
		expect(late(...open, [10, -3])).toBe(1);
		expect(late(...open, [10, "down"], [11, 10.5])).toBe(0);
		const { history } = watch(...open);
		expect(trackBackupDates(history, [sonarr(10, "none")]).late).toHaveLength(
			1,
		);
		// A removed connection, or a backup taken off the list, is no longer followed.
		expect(trackBackupDates(history, []).late).toEqual([]);
		const other = sonarr(10, [null]);
		if (other.reading?.backups) other.reading.backups[0].name = "Other";
		expect(trackBackupDates(history, [other]).late).toEqual([]);
	});

	it("says which connection, how old and what is usual, without waking anyone", () => {
		const [overdue] = findProblems({
			...quiet,
			now: at(60 * perDay),
			lateBackups: watch(...daily, [6, 2]).late,
		});
		expect(overdue.urgent).toBeNull();
		expect(overdue.finding).toMatchObject({
			severity: "warning",
			subject: { type: "provider" },
			detail:
				"System backup: at the last check, the last one that succeeded was 4 days old. It usually comes every 24 hours.",
		});
		const [failed] = findProblems({
			...quiet,
			lateBackups: watch([2.5, 1, 2]).late,
		});
		expect(failed.finding.title).toMatch(/last backup of .* did not succeed$/);
		expect(failed.finding.detail).toContain(
			"A later attempt did not end in a new backup.",
		);
	});
});

it("tells of a broken route or an ended certificate once two passes agree", () => {
	const seen = [
		conclusion(),
		conclusion({ id: "c", topic: "certificate", severity: "info" }),
	];
	const first = trackConclusions({}, seen, at(0));
	expect(first.confirmed).toEqual([]);
	expect(
		trackConclusions(first.since, seen, at(60)).confirmed.map(({ id }) => id),
	).toEqual(["route:1"]);

	const problems = findProblems({
		...quiet,
		conclusions: [
			conclusion(),
			conclusion({
				id: "cert",
				topic: "certificate",
				severity: "warning",
				summary: "It ends soon.",
				subject: {},
			}),
		],
	});
	expect(
		problems.map(({ urgent, finding }) => [finding.severity, urgent]),
	).toEqual([
		["critical", "route"],
		["warning", null],
	]);
	const [ended, invalid] = findProblems({
		...quiet,
		conclusions: ["certificate-ended", "certificate-invalid-name"].map((code) =>
			conclusion({ id: code, code, topic: "certificate", subject: {} }),
		),
	});
	expect([ended.urgent, invalid.urgent]).toEqual([
		"certificate-expired",
		"certificate",
	]);
	expect(problems[0].finding.detail).toContain('"films.home.test"');
});

it("lets a silent device stand for its routes and connections, and ignores one that is often off", () => {
	const silent = {
		key: "silent:box",
		kind: "silent" as const,
		hostId: "box",
		ip,
		since: at(0).toISOString(),
		usuallyOn: true,
		maybeMoved: null,
		to: null,
	};
	const input = {
		...quiet,
		drift: [silent],
		conclusions: [conclusion()],
		providers: [
			provider("one", []),
			provider("other", [], "http://192.168.1.99"),
		],
	};
	const [only, ...rest] = findProblems(input);
	expect(rest).toEqual([]);
	expect(only).toMatchObject({ urgent: "device", covers: ["provider:one"] });
	expect(
		findProblems({
			...input,
			conclusions: [],
			drift: [{ ...silent, usuallyOn: false }],
		}),
	).toEqual([]);
	expect(
		findProblems({
			...input,
			cutOff: { since: at(0).toISOString(), ips: [ip], router: true },
		}),
	).toHaveLength(1);
});

it("replaces an address only where it stands alone", () => {
	expect(
		swapAddress(
			"10.0.0.1, 10.0.0.12, 110.0.0.1, http://10.0.0.1:80. 10.0.0.1.",
			"10.0.0.1",
			"10.0.0.9",
		),
	).toBe("10.0.0.9, 10.0.0.12, 110.0.0.1, http://10.0.0.9:80. 10.0.0.9.");
});

it("keeps scans in the night and away from full hours", () => {
	for (const random of [0, 0.3, 0.999]) {
		const night = nightSlot(at(0), random);
		expect(night.getHours()).toBeGreaterThanOrEqual(1);
		expect(night.getHours()).toBeLessThan(5);
		for (const slot of [
			night,
			quietSlot(at(0), random),
			quietSlot(at(25), random),
		]) {
			expect(slot.getMinutes()).toBeGreaterThanOrEqual(10);
			expect(slot.getMinutes()).toBeLessThan(50);
			expect(slot.getTime()).toBeGreaterThanOrEqual(t0 + 30 * 60_000);
		}
	}
});
