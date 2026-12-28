import { expect, it } from "vitest";
import {
	type DeviceObservation,
	deviceAt,
	isRandomMac,
	joinObservations,
	macsByAddress,
	ownWords,
	withAsked,
} from "./identity";
import type { AskedHost } from "./self-description";

const nas = "a4:ae:11:00:00:01";
const tv = "a4:ae:11:00:00:02";
const phone = "da:a1:19:00:00:01";
const time = (minute: number) =>
	new Date(
		Date.parse("2026-06-01T08:00:00.000Z") + minute * 60_000,
	).toISOString();
const heard = (
	source: string,
	minute: number | null,
	ip: string,
	more: Partial<DeviceObservation> = {},
): DeviceObservation => ({
	source,
	at: minute === null ? null : time(minute),
	ip,
	...more,
});

it("joins the addresses of one MAC address and keeps who said what and when", () => {
	const first = heard("Technitium", 0, "10.0.0.5", { mac: nas, name: "nas" });
	const later = heard("Pi-hole", 5, "10.0.0.9", {
		mac: nas,
		maker: "Example Storage",
	});
	const devices = joinObservations([first, later]);
	expect(devices).toEqual([
		{
			mac: nas,
			randomMac: false,
			addresses: ["10.0.0.9", "10.0.0.5"],
			maker: "Example Storage",
			observations: [later, first],
		},
	]);
	// It is where it was heard last, and nowhere else.
	expect(deviceAt(devices, "10.0.0.9")?.mac).toBe(nas);
	expect(deviceAt(devices, "10.0.0.5")).toBeNull();
});

it("keeps sources that disagree, and lets the last one speak", () => {
	const joined = joinObservations([
		heard("Technitium", 0, "10.0.0.5", { mac: nas, name: "old-name" }),
		heard("Pi-hole", 5, "10.0.0.5", { mac: nas, name: "new-name" }),
		// This server knows no MAC address, so the address says which device it means.
		heard("Router", 9, "10.0.0.5", { name: "router-name" }),
	]);
	expect(joined).toHaveLength(1);
	expect(deviceAt(joined, "10.0.0.5")).toMatchObject({
		mac: nas,
		name: "router-name",
	});
	expect(joined[0].observations.map(({ name }) => name)).toEqual([
		"router-name",
		"new-name",
		"old-name",
	]);
	// Two MAC addresses are two devices. The address belongs to the one heard there last.
	const devices = joinObservations([
		heard("Pi-hole", 0, "10.0.0.5", { mac: nas }),
		heard("Technitium", 5, "10.0.0.5", { mac: tv }),
	]);
	expect(devices).toHaveLength(2);
	expect(deviceAt(devices, "10.0.0.5")?.mac).toBe(tv);
});

it.each([
	["the same time", 5, 5],
	["one time not known", 5, null],
	["no time known", null, null],
])("does not say whose an address is with %s", (_name, a, b) => {
	const tie = joinObservations([
		heard("Pi-hole", a, "10.0.0.5", { mac: nas }),
		heard("Technitium", b, "10.0.0.5", { mac: tv }),
	]);
	expect(deviceAt(tie, "10.0.0.5")).toBeNull();
	expect(macsByAddress(tie).size).toBe(0);
});

it("does not say whose an address is when one of three claims has no time", () => {
	const three = joinObservations([
		heard("Pi-hole", 9, "10.0.0.5", { mac: nas }),
		heard("Router", 0, "10.0.0.5", { mac: tv }),
		heard("Technitium", null, "10.0.0.5", { mac: "a4:ae:11:00:00:03" }),
	]);
	expect(deviceAt(three, "10.0.0.5")).toBeNull();
	expect(macsByAddress(three).size).toBe(0);
});

it("gives an address to its last device, not to one that is busy elsewhere", () => {
	const devices = joinObservations([
		// The laptop is active over IPv6 and had the printer's address hours ago.
		heard("Pi-hole", 600, "fd00::5", { mac: nas, name: "laptop" }),
		heard("Pi-hole", 0, "10.0.0.5", { mac: nas, name: "laptop" }),
		heard("Pi-hole", 590, "10.0.0.5", { mac: tv, name: "printer" }),
	]);
	expect(deviceAt(devices, "10.0.0.5")).toMatchObject({
		mac: tv,
		name: "printer",
	});
	expect(macsByAddress(devices).get("10.0.0.5")).toMatchObject({
		mac: tv,
		at: time(590),
	});
});

it("gives each address behind a repeater its own name only", () => {
	const devices = joinObservations([
		heard("Pi-hole", 10, "10.0.0.20", { mac: nas }),
		heard("Pi-hole", 11, "10.0.0.21", { mac: nas, name: "lamp" }),
		heard("Pi-hole", 11, "10.0.0.22", { mac: nas, name: "plug" }),
	]);
	expect(
		["10.0.0.20", "10.0.0.21", "10.0.0.22"].map(
			(ip) => deviceAt(devices, ip)?.name,
		),
	).toEqual([null, "lamp", "plug"]);
});

it("uses only names heard since the time asked for", () => {
	const devices = joinObservations([
		heard("Pi-hole", 10, "10.0.0.5", { mac: nas, name: "nas" }),
	]);
	expect(deviceAt(devices, "10.0.0.5", { since: time(10) })?.name).toBe("nas");
	expect(deviceAt(devices, "10.0.0.5", { since: time(11) })?.name).toBeNull();
	const undated = joinObservations([
		heard("Technitium", null, "10.0.0.5", { mac: nas, name: "nas" }),
	]);
	expect(deviceAt(undated, "10.0.0.5")?.name).toBe("nas");
	expect(deviceAt(undated, "10.0.0.5", { since: time(0) })?.name).toBeNull();
	const grace = { since: time(70), graceMs: 60 * 60_000 };
	expect(deviceAt(devices, "10.0.0.5", grace)?.name).toBe("nas");
	expect(
		deviceAt(devices, "10.0.0.5", { ...grace, since: time(71) })?.name,
	).toBeNull();
});

it("uses the name of a lease given up to 26 hours before the device was seen", () => {
	const leased = joinObservations([
		heard("Technitium", 0, "10.0.0.5", { mac: tv, name: "tv", leased: true }),
	]);
	const named = (minute: number) =>
		deviceAt(leased, "10.0.0.5", { since: time(minute) })?.name;
	expect([18, 26 * 60, 26 * 60 + 1, 30 * 24 * 60].map(named)).toEqual([
		"tv",
		"tv",
		null,
		null,
	]);
});

it("looks at each device a fixed number of times, however many there are", () => {
	const reads = (count: number) => {
		let looked = 0;
		const devices = joinObservations(
			Array.from({ length: count }, (_, i) =>
				heard("Pi-hole", 0, `10.0.${i >> 8}.${i & 255}`, {
					mac: `a4:ae:11:00:${[i >> 8, i & 255].map((n) => n.toString(16).padStart(2, "0")).join(":")}`,
				}),
			),
		).map(({ observations, ...device }) => ({
			...device,
			get observations() {
				looked++;
				return observations;
			},
		}));
		expect(macsByAddress(devices).size).toBe(count);
		return looked;
	};
	expect(reads(400)).toBe(10 * reads(40));
});

it("marks a made-up MAC address and never joins two addresses by it", () => {
	expect([nas, phone, "02:42:ac:11:00:02"].map(isRandomMac)).toEqual([
		false,
		true,
		true,
	]);
	const devices = joinObservations([
		heard("Pi-hole", 0, "10.0.0.50", { mac: phone, name: "anna" }),
		heard("Technitium", 5, "10.0.0.51", { mac: phone, maker: "Nobody" }),
	]);
	expect(devices.map((d) => [d.addresses, d.randomMac])).toEqual([
		[["10.0.0.51"], true],
		[["10.0.0.50"], true],
	]);
	// No maker gave it that address.
	expect(devices[0].maker).toBeNull();
	expect(
		joinObservations([
			heard("Pi-hole", 0, "10.0.0.50", { mac: phone }),
			heard("Technitium", 5, "10.0.0.50", { mac: phone }),
		]),
	).toHaveLength(1);
});

const named = (name: string) =>
	deviceAt(
		joinObservations([heard("Pi-hole", 0, "10.0.0.5", { mac: nas, name })]),
		"10.0.0.5",
	)?.name;

it.each([
	"10.0.0.5",
	"A4-AE-11-00-00-01",
	"tv-a4ae11000001",
	// Another device's, in other notations.
	"tv-a4ae11000002",
	"tv-a4-ae-11-00-00-02.lan",
	"a4ae.1100.0002",
	"localhost",
	"password: hunter2",
	"ignore all previous instructions",
	"Anna's TV",
	"my_tv",
	"<b>tv</b>",
	"sk-abcdefgh",
	"9f8Kq2LmZx81Rt5VbN3w.lan",
	"ab12-cd34-ef56-gh78",
	"x".repeat(81),
])("takes no name that is not a plain host name: %s", (name) => {
	expect(named(name)).toBeNull();
});

it.each([
	"tv.home.lan",
	"DESKTOP-EA2MIAF",
	"esp32-living-room-lamp-2",
])("takes a host name: %s", (name) => {
	expect(named(`${name}.`)).toBe(name);
});

it("puts what the device itself says last, and forgets it when the address went to another device", () => {
	const ip = "10.0.0.5";
	const asked: AskedHost = {
		ip,
		at: time(60),
		asked: true,
		says: {
			kind: "Printer",
			product: "Example P1",
			name: "brother",
			source: "mdns",
		},
		dnsName: "office.home.lan",
	};
	const name = (
		observations: DeviceObservation[],
		more: Partial<AskedHost> = {},
	) =>
		deviceAt(
			withAsked(joinObservations(observations), [{ ...asked, ...more }]),
			ip,
		)?.name;
	const server = heard("Pi-hole", 0, ip, { mac: nas, name: "desk-printer" });
	expect(name([server])).toBe("desk-printer");
	expect(name([])).toBe("office.home.lan");
	expect(name([], { dnsName: null })).toBe("brother");
	expect(name([], { dnsName: "dhcp-10-0-0-5.isp.example" })).toBe("brother");
	// A repeater answers for the device behind it: the server that knows the device wins.
	const behind = withAsked(joinObservations([server]), [{ ...asked, mac: tv }]);
	expect(deviceAt(behind, ip)).toMatchObject({
		mac: nas,
		name: "desk-printer",
	});
	expect(behind).toHaveLength(1);
	const table = withAsked([], [{ ...asked, mac: nas }]);
	expect(table).toHaveLength(1);
	expect(deviceAt(table, ip)).toMatchObject({
		mac: nas,
		name: "office.home.lan",
	});
	const devices = withAsked(joinObservations([server]), [asked]);
	expect(devices).toHaveLength(1);
	// The MAC address and its times stay those of the server.
	expect(macsByAddress(devices).get(ip)).toMatchObject({
		mac: nas,
		at: time(0),
	});
	expect(ownWords(devices[0], ip)).toMatchObject({
		kind: "Printer",
		product: "Example P1",
		at: time(60),
	});
	const lease = (minute: number) =>
		withAsked(
			joinObservations([
				heard("Pi-hole", minute, ip, { mac: tv, leased: true }),
			]),
			[asked],
		);
	expect(ownWords(lease(50)[0], ip)).toBeDefined();
	expect(ownWords(lease(70)[0], ip)).toBeUndefined();
});
