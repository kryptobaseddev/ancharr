import { expect, it } from "vitest";
import { keyQuestion, radarr, unknown, view } from "./live-setup.fixture";
import {
	alsoFits,
	certainty,
	deviceKnowledge,
	keyRequest,
	lastNames,
	mapRelations,
	moreBudget,
	networkMap,
	onlyOwnPick,
	openQuestions,
	ownsInventory,
	planFields,
	planGate,
	planOutcome,
	planWords,
	rangesToConfirm,
	runStatus,
	serviceName,
	stalledSince,
	toldCounts,
	undoneTogether,
} from "./live-setup-model";
import type { SetupPlanItem } from "./setup-agent-client";

it("draws found services by network and device in address order", () => {
	const other = { ...radarr, id: "b", ip: "192.168.7.3", port: 80 };
	const same = { ...radarr, id: "c", port: 80 };
	const map = networkMap([
		radarr,
		unknown,
		other,
		same,
		{ ...unknown, id: "d", status: "skipped", ip: "192.168.50.1" },
		{ ...unknown, id: "e", kind: "lead", ip: "192.168.50.2" },
	]);
	expect(
		map.map((item) => [item.prefix, item.hosts.map((host) => host.ip)]),
	).toEqual([
		["192.168.7", ["192.168.7.3"]],
		["192.168.50", ["192.168.50.9", "192.168.50.20"]],
	]);
	expect(map[1].hosts[1].services.map((item) => item.port)).toEqual([80, 7878]);
	const detail = { ...unknown.detail, knownAs: "tv.home.lan" };
	expect(networkMap([{ ...unknown, detail }])[0].hosts[0].called).toEqual({
		name: "tv.home.lan",
		from: "network",
	});
	expect(map[1].hosts[1].called).toBeNull();
	// The owner said what it is, not what it is called.
	const called = (name: string, more = {}) =>
		networkMap([
			{
				...unknown,
				detail: {
					...unknown.detail,
					...more,
					device: { name, confirmed: true },
				},
			},
		])[0].hosts[0].called;
	expect(called("Unidentified device at 192.168.50.9")).toBeNull();
	expect(
		called("Unidentified device at 192.168.50.9", { knownAs: "tv.home.lan" }),
	).toEqual({ name: "tv.home.lan", from: "network" });
	expect(called("NAS")).toEqual({ name: "NAS", from: "owner" });
	// What the device says about itself comes after every other name.
	const says = { says: { kind: "Printer", product: "Example P1" } };
	expect(called("Unidentified device at 192.168.50.9", says)).toEqual({
		name: "Example P1",
		from: "device",
	});
	expect(
		called("Unidentified device at 192.168.50.9", {
			...says,
			knownAs: "tv.home.lan",
		}),
	).toMatchObject({ from: "network" });
	expect(called("Desk", says)).toEqual({ name: "Desk", from: "owner" });
});

it("shows devices without a service when they say what they are, and counts the others", () => {
	const devices = [
		{ ip: "192.168.50.30", says: { kind: "TV" as const } },
		{ ip: "192.168.50.31" },
		{ ip: "192.168.50.32", device: { name: "Lamp", confirmed: true } },
		{ ip: radarr.ip as string },
		{ ip: unknown.ip as string },
	];
	const [network] = networkMap([radarr, unknown], devices);
	expect(network.hosts.map(({ ip, says }) => [ip, says])).toEqual([
		[unknown.ip, null],
		[radarr.ip, null],
		["192.168.50.30", "Says it is a TV"],
		["192.168.50.32", null],
	]);
	// Radarr's device is known by what runs on it, the lamp by its owner.
	const asked = devices.map((one) => ({ ...one, asked: true as const }));
	expect(toldCounts(view({ work: [radarr, unknown], devices: asked }))).toEqual(
		{ told: 1, silent: 2 },
	);
	// A run of an older version asked nobody.
	expect(toldCounts(view({ work: [radarr, unknown], devices }))).toEqual({
		told: 0,
		silent: 0,
	});
});

it("counts identified, partly identified and unknown devices, each device once", () => {
	const lost = { ...unknown, id: "u1", ip: "192.168.50.60" };
	const devices = [
		{ ip: `${radarr.ip}` },
		{ ip: "192.168.50.30", says: { kind: "TV" as const } },
		{ ip: "192.168.50.31", device: { name: "Lamp", confirmed: true } },
		{ ip: "192.168.50.32", knownAs: "tablet.home.lan" },
		{ ip: "192.168.50.33" },
		{ ip: "192.168.50.34" },
		{ ip: lost.ip },
		// One record, two addresses.
		...["192.168.50.70", "192.168.50.71"].map((ip) => ({
			ip,
			device: { id: "nas", name: "Attic", confirmed: true },
		})),
	];
	const known = deviceKnowledge(
		view({
			work: [
				radarr,
				{ ...radarr, id: "again", port: 80 },
				lost,
				{ ...lost, id: "u4", ip: "192.168.50.34", status: "skipped" },
				{
					...lost,
					id: "u5",
					ip: "192.168.50.33",
					status: "skipped",
					detail: { ...lost.detail, sameAs: "u4" },
				},
				{ ...lost, id: "u2", port: 81 },
				// What answers to a name is behind the proxy, not a device.
				{
					...unknown,
					id: "u3",
					ip: "192.168.50.61",
					detail: { ...unknown.detail, hostHeader: "app.home.example" },
				},
			],
			devices,
		}),
	);
	expect(known).toMatchObject({ identified: 3, partly: 3, unknown: 2 });
	expect(known.groups.map(({ count, step }) => [count, step])).toEqual([
		[1, expect.stringMatching(/Open the address in your browser/)],
		[1, expect.stringMatching(/Your router or DNS server often knows/)],
	]);
	expect(deviceKnowledge(view({ work: [radarr] })).groups).toEqual([]);
});

it("names only recognized services and keeps device text as a quote", () => {
	expect(serviceName(radarr)).toEqual({ name: "Radarr", reported: null });
	expect(serviceName(unknown)).toEqual({
		name: "Unidentified service",
		reported: unknown.label,
	});
	const service = (id: string) =>
		serviceName({
			...unknown,
			confidence: 0.9,
			label: "Click here",
			detail: { service: id },
		});
	expect(service("jellyfin")).toEqual({ name: "Jellyfin", reported: null });
	expect(service("constructor")).toEqual({
		name: "Unidentified service",
		reported: "Click here",
	});
	expect(certainty(unknown).label).toBe("Not known yet");
	expect(
		certainty({ ...radarr, detail: { ...radarr.detail, connected: true } })
			.label,
	).toBe("Connected");
});

it("ties a key to a known service and exact origin, or takes no key", () => {
	expect(keyRequest(keyQuestion)).toEqual({
		...keyQuestion.credential,
		previousTlsKeySha256: null,
		sameProductAt: [],
	});
	expect(keyRequest({ ...keyQuestion, credential: null })).toBeNull();
	for (const origin of [
		"",
		"javascript:alert(1)",
		"http://user@192.168.50.20:7878",
		"http://192.168.50.20:7878/path",
	])
		expect(
			keyRequest({
				...keyQuestion,
				credential: {
					driver: "radarr",
					origin,
					tlsKeySha256: null,
					previousOrigin: null,
				},
			}),
		).toBeNull();
});

it("explains every way a run can stand still", () => {
	const title = (run: Parameters<typeof view>[0]) => runStatus(view(run)).title;
	expect(title({})).toBe("Scanning your network");
	expect(title({ run: { status: "paused", pauseReason: "owner" } })).toBe(
		"Paused",
	);
	expect(title({ run: { status: "paused", pauseReason: "restart" } })).toBe(
		"Interrupted",
	);
	expect(title({ run: { status: "paused", pauseReason: "ips" } })).toBe(
		"Paused to protect the scan",
	);
	expect(
		runStatus(
			view({
				run: { status: "paused", pauseReason: "knowledge", error: "For all" },
				events: [
					{
						seq: 1,
						type: "status",
						phase: "correlate",
						text: "Disk full",
						data: {},
						at: "2030-01-01T00:00:00.000Z",
					},
				],
			}),
		).detail,
	).toBe("Disk full Open Knowledge to try again, then resume here.");
	expect(title({ run: { status: "completed" } })).toBe("Nothing found");
	expect(title({ run: { status: "completed" }, work: [radarr] })).toBe(
		"Setup is complete",
	);
	expect(
		title({
			run: { status: "completed" },
			work: [radarr],
			questions: [keyQuestion],
		}),
	).toBe("Setup is waiting for you");
});

it("raises only the limit that was reached and stops at the ceiling", () => {
	const base = view().run;
	expect(moreBudget(base)).toBeNull();
	const tokens = moreBudget({
		...base,
		usage: { ...base.usage, tokens: 400_000 },
	});
	expect(tokens?.budget).toEqual({ maxTokens: 800_000 });
	expect(tokens?.summary).toContain("may charge");
	expect(
		moreBudget({
			...base,
			budget: { ...base.budget, maxSteps: 5_000 },
			usage: { ...base.usage, steps: 5_000 },
		}),
	).toBeNull();
});
it("shows nested plan state in words and leaves out the hub's own flags", () => {
	expect(
		planFields({
			zone: "home.arpa",
			dns: { recordIp: "192.168.50.20", ttl: null },
			canApply: true,
			reason: "Ready",
		}),
	).toEqual([
		{ label: "private zone", value: "home.arpa", quoted: false },
		{ label: "DNS address", value: "192.168.50.20", quoted: false },
		{ label: "DNS ttl", value: "none", quoted: false },
	]);
});

it("keeps every plan value that has no sentence of its own", () => {
	const { now, after } = planWords({
		...route,
		before: { dns: "strange", newField: "x" },
		after: { fqdn: "films.home.example", canApply: false },
	});
	expect(now.lines).toEqual([]);
	expect(now.fields.map(({ value }) => value)).toEqual(["strange", "x"]);
	expect(after.fields.map(({ value }) => value)).toEqual([
		"films.home.example",
	]);
});

it("never calls a DNS server in charge when it is not", () => {
	const label = (authoritative: boolean) =>
		planWords({
			...route,
			before: { dnsServer: { name: "dns-01", authoritative } },
		}).now.fields;
	expect(label(true)).toEqual([
		{ label: "DNS server in charge", value: "dns-01", quoted: true },
	]);
	expect(label(false)[0].label).toBe("DNS server, not in charge of this zone");
});

it("places each relation at both ends, and never shows the id of a record that is gone", () => {
	const nas = {
		...radarr,
		detail: { serviceId: "s-radarr", hostId: "h-nas" },
	};
	const dns = {
		...radarr,
		id: "work-dns",
		ip: "192.168.50.3",
		detail: { hostId: "h-dns" },
	};
	const relation = { from: "h-dns", to: "s-radarr", inferred: false };
	const map = mapRelations(
		view({
			work: [nas, dns],
			relations: [
				{ ...relation, kind: "storage", inferred: true },
				{ ...relation, kind: "network" },
				{ ...relation, kind: "dns", to: "gone" },
				{ ...relation, kind: "vpn", from: "a", to: "b" },
				{ from: "s-radarr", to: "h-nas", kind: "runs-on", inferred: true },
			],
			records: [
				{ ref: "host:a", name: "Old NAS", address: null, confirmed: true },
			],
		}),
	);
	expect(map.lines).toHaveLength(1);
	expect(map.lines).toMatchObject([
		{ from: "host:192.168.50.3", to: "service:work-radarr", inferred: false },
	]);
	expect(map.at.get("service:work-radarr")).toMatchObject([
		{ before: "Holds data for 192.168.50.3" },
		{ before: "Connected from 192.168.50.3" },
	]);
	expect(map.at.get("host:192.168.50.3")).toMatchObject([
		{ before: "Keeps its data on Radarr (192.168.50.20)" },
		{ before: "Connects to Radarr (192.168.50.20)" },
		{ before: "Points names to a record that is gone" },
	]);
	expect(map.elsewhere).toMatchObject([
		{ before: "Old NAS: Carries Tailscale traffic to a record that is gone" },
	]);
});

it("takes over the inventory while it works and after it recorded devices", () => {
	const host = {
		id: "c",
		kind: "host" as const,
		target: "h",
		jobId: null,
		after: null,
		status: "applied" as const,
	};
	const ended = { status: "completed" as const };
	expect(ownsInventory(null)).toBe(false);
	expect(ownsInventory(view())).toBe(true);
	expect(ownsInventory(view({ run: ended }))).toBe(false);
	expect(ownsInventory(view({ run: ended, questions: [keyQuestion] }))).toBe(
		true,
	);
	expect(ownsInventory(view({ run: ended, changes: [host] }))).toBe(true);
	expect(
		ownsInventory(
			view({ run: ended, changes: [{ ...host, status: "undone" }] }),
		),
	).toBe(false);
});

it("asks nothing for a run that can no longer use the answer", () => {
	const count = (status: "completed" | "cancelled" | "failed" | "paused") =>
		openQuestions(view({ run: { status }, questions: [keyQuestion] })).length;
	expect(count("paused")).toBe(1);
	expect(count("completed")).toBe(1);
	expect(count("cancelled")).toBe(0);
	expect(count("failed")).toBe(0);
});

it("lets the owner approve only the plan they read", () => {
	expect(planGate(null, null)).toBe("waiting");
	expect(planGate("a", "a")).toBe("ready");
	expect(planGate("a", "b")).toBe("changed");
	expect(planGate("a", null)).toBe("waiting");
});

it("calls a run stalled only for its pace, and never from a skewed clock alone", () => {
	const at = "2030-01-01T00:00:00.000Z";
	const after = (minutes: number) => Date.parse(at) + minutes * 60_000;
	const { run } = view({ run: { progressAt: at } });
	const minute = 60_000;
	expect(stalledSince(run, after(2), 2 * minute)).toBeNull();
	expect(stalledSince(run, after(3), 2 * minute)).toBe(at);
	expect(stalledSince(run, after(30), 5_000)).toBeNull();
	expect(
		stalledSince({ ...run, pace: "slow" }, after(9), 9 * minute),
	).toBeNull();
	expect(stalledSince({ ...run, pace: "slow" }, after(10), 9 * minute)).toBe(
		at,
	);
	expect(
		stalledSince({ ...run, status: "paused" }, after(30), 9 * minute),
	).toBeNull();
	expect(
		stalledSince({ ...run, progressAt: undefined }, after(30), 9 * minute),
	).toBeNull();
});

it("lists every range one confirmation covers", () => {
	const home = "192.168.50.0/24";
	expect(rangesToConfirm([home], "100.101.102.0/24")).toEqual([]);
	expect(rangesToConfirm(["10.0.0.0/16"], null)).toEqual([
		{ cidr: "10.0.0.0/16", addresses: 65_536 },
	]);
	expect(
		rangesToConfirm([home, "10.0.0.0/16"], "100.101.0.0/20").map(
			({ cidr }) => cidr,
		),
	).toEqual([home, "10.0.0.0/16", "100.101.0.0/20"]);
});
const route: SetupPlanItem = {
	id: "a",
	system: "proxy",
	summary: "Proxy host films",
	before: null,
	after: { canApply: true },
	status: "proposed",
	reason: null,
	options: {
		certificates: [
			{ id: 1, label: { untrusted: true, text: "*.home.example" } },
			{ id: 2, label: { untrusted: true, text: "films.home.example" } },
		],
		chosen: { certificateId: 1 },
	},
};
const pick = (chosen: NonNullable<SetupPlanItem["options"]>["chosen"]) => ({
	options: { ...route.options, chosen },
});

it("leaves out of an approval whatever still needs the owner", () => {
	expect(planOutcome(route)).toMatchObject({
		label: "Proposed",
		applicable: true,
	});
	expect(planOutcome({ ...route, ready: false }).applicable).toBe(false);
	for (const chosen of [{}, { certificateId: 7 }])
		expect(planOutcome({ ...route, ...pick(chosen) })).toMatchObject({
			label: "Needs a choice",
			applicable: false,
		});
	const tag = { ...route, options: { chosen: {}, confirmDevice: "nas-01" } };
	expect(planOutcome(tag).label).toBe("Needs the device name");
	expect(planOutcome(tag, "NAS-01").applicable).toBe(false);
	expect(planOutcome(tag, "nas-01").applicable).toBe(true);
});

it("offers one pick for every open item it fits", () => {
	const others = [
		{ ...route, id: "b", ...pick({}) },
		{ ...route, id: "c" },
		{ ...route, id: "d", ...pick({}), status: "applied" as const },
		{ ...route, id: "e", options: { certificates: [], chosen: {} } },
	];
	expect(
		alsoFits([route, ...others], "a", "certificateId", 1).map(({ id }) => id),
	).toEqual(["b"]);
	expect(
		alsoFits([route, ...others], "a", "certificateId", 2).map(({ id }) => id),
	).toEqual(["b", "c"]);
});

it("trusts a new plan without a warning only for what the owner's pick explains", () => {
	const shown = {
		...route,
		before: { proxy: "create", zone: "home.example" },
		after: { fqdn: "films.home.example", canApply: true },
	};
	const other = { ...shown, id: "b" };
	const picked = {
		...shown,
		...pick({ certificateId: 2 }),
		before: { ...shown.before, proxy: "conflict" },
		after: { ...shown.after, canApply: false, reason: "In use" },
	};
	const own = (...after: SetupPlanItem[]) =>
		onlyOwnPick([shown, other], after, "a", "certificateId");
	expect(own(picked, other)).toBe(true);
	// The same pick on another item, or anything else on this one, has to be read.
	expect(own(picked, { ...other, ...pick({ certificateId: 2 }) })).toBe(false);
	expect(
		own(
			{ ...picked, after: { ...picked.after, fqdn: "x.home.example" } },
			other,
		),
	).toBe(false);
	expect(own({ ...picked, note: "This app can run programs." }, other)).toBe(
		false,
	);
	expect(own(picked)).toBe(false);
	// The first preview of an item follows from the pick that completed it.
	const blank = { ...route, ...pick({}), after: null };
	expect(onlyOwnPick([blank], [shown], "a", "certificateId")).toBe(true);
});

it("keeps a pick for all on the same proxy, and a device on one item", () => {
	const on = (id: string, proxyProviderId: string, certificateId?: number) => ({
		...route,
		id,
		...pick({ proxyProviderId, certificateId }),
	});
	expect(
		alsoFits(
			[on("a", "npm-1", 1), on("b", "npm-1"), on("c", "npm-2")],
			"a",
			"certificateId",
			1,
		).map(({ id }) => id),
	).toEqual(["b"]);
	const tag = (id: string) => ({
		...route,
		id,
		options: {
			devices: [{ id: "n1", label: { untrusted: true as const, text: "nas" } }],
			chosen: {},
		},
	});
	expect(alsoFits([tag("a"), tag("b")], "a", "nodeId", "n1")).toEqual([]);
});

it("names every change an undo of one takes along", () => {
	const change = (id: string, kind: "host" | "provider", step?: string) => ({
		id,
		kind,
		target: id,
		jobId: null,
		after: { step },
		status: "applied" as const,
	});
	const [a, ...rest] = [
		change("a", "host", "s1"),
		change("b", "host", "s1"),
		change("c", "host", "s2"),
		change("d", "provider", "s1"),
	];
	expect(undoneTogether([a, ...rest], a).map(({ id }) => id)).toEqual(["b"]);
	expect(undoneTogether([a, ...rest], rest[2])).toEqual([]);
});

it("never calls a guess, or what the owner said it is not, by that name", () => {
	const guess = { ...radarr, confidence: 0.4 };
	expect(serviceName(guess).name).toBe("Possibly Radarr");
	expect(certainty(guess).label).toBe("Not known yet");
	const denied = { ...guess, detail: { ...guess.detail, asDevice: true } };
	expect(serviceName(denied).name).toBe("Unidentified service");
	const settled = {
		...guess,
		detail: { ...guess.detail, ownerConfirmed: true },
	};
	expect(serviceName(settled).name).toBe("Radarr");
	expect(certainty(settled).label).toBe("Confirmed");
});

it("offers the newest names to undo, and those that were refused last", () => {
	const named = (id: string, names: object[]) => ({
		...unknown,
		id,
		detail: { names },
	});
	const older = { batch: "names:r:1:b", name: "TV" };
	const newer = { batch: "names:r:2:a", name: "Laptop" };
	expect(lastNames(view({ work: [named("a", [older, newer])] }))).toEqual({
		batch: newer.batch,
		count: 1,
	});
	expect(
		lastNames(
			view({
				work: [
					named("a", [older, { ...newer, kept: true }]),
					named("b", [older]),
				],
			}),
		),
	).toEqual({ batch: older.batch, count: 2 });
});
