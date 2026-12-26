import { createSocket, type Socket } from "node:dgram";
import { expect, it, onTestFinished } from "vitest";
import { dnsAnswer, dnsQuery, dnsTypes, maxDnsBytes } from "./dns-message";
import { runDiscovery } from "./engine";
import {
	describe as describeDevice,
	descriptionAt,
	hear,
	inItsWords,
	readDescription,
} from "./self-description";
import { page, type SimHost, simulatedLab } from "./simulated-lab";
import {
	description,
	type Speaker,
	searchReply,
	speak,
	spoken,
} from "./simulated-speaker";
import { askDirectly, nodeTransport } from "./transport.server";
import type { RunDiscoveryOptions } from "./types";

const ip = "192.168.1.20";
const scope = {
	ranges: [
		{
			cidr: "192.168.1.16/28",
			kind: "lan" as const,
			confirmedAt: "2026-12-24T08:00:00.000Z",
		},
	],
	excluded: [],
};
const xml = (fields: Record<string, string>) => ({
	...page(""),
	body: description(fields),
});
const box = (device: Speaker, ports: SimHost["ports"] = {}): SimHost => ({
	ports,
	udp: (port, payload) => speak(device, port, payload),
});

async function scan(
	hosts: Record<string, SimHost>,
	more: Partial<RunDiscoveryOptions> = {},
) {
	const lab = simulatedLab(hosts);
	const { observations, coverage, run } = await runDiscovery({
		scope,
		seeds: [],
		ports: [],
		signal: new AbortController().signal,
		transport: lab,
		...more,
		budget: {
			concurrency: 4,
			perHostDelayMs: 0,
			timeoutMs: 20,
			...more.budget,
		},
	});
	const says = observations
		.filter(({ kind }) => kind.startsWith("self-"))
		.map(({ ip, source, kind, value }) => [ip, source, kind, value.text]);
	return { lab, says, coverage, run, observations };
}

const service = (type: string, txt = {}, instance = "One") => ({
	type,
	instance,
	txt,
});

it.each<[string, Speaker, string | null]>([
	[
		"a printer",
		{
			services: [
				service("_ipp._tcp", { ty: "Brother HL-L2350DW series" }),
				service("_http._tcp"),
			],
		},
		"Says it is a printer (Brother HL-L2350DW)",
	],
	[
		"a printer by its driver fields",
		{
			services: [
				service("_printer._tcp", { usb_MFG: "HP", usb_MDL: "LaserJet 400" }),
			],
		},
		"Says it is a printer (HP LaserJet 400)",
	],
	[
		"a Cast stick",
		{
			services: [service("_googlecast._tcp", { md: "Chromecast", ca: "4101" })],
		},
		"Says it is a TV (Chromecast)",
	],
	[
		"a Cast speaker",
		{
			services: [service("_googlecast._tcp", { md: "Nest Mini", ca: "4100" })],
		},
		"Says it is a speaker (Nest Mini)",
	],
	[
		"an Apple TV",
		{ services: [service("_airplay._tcp", { model: "AppleTV11,1" })] },
		"Says it is a TV (Apple TV)",
	],
	[
		"a Mac that shares a printer",
		{
			model: "Mac14,3",
			services: [service("_ssh._tcp"), service("_ipp._tcp", { ty: "Brother" })],
		},
		"Says it is a computer (Apple Mac)",
	],
	[
		"a Linux server that shares a printer",
		{
			services: [
				service("_workstation._tcp"),
				service("_ipp._tcp", { ty: "Brother" }),
			],
		},
		null,
	],
	[
		"a HomeKit plug",
		{ services: [service("_hap._tcp", { md: "Eve Energy", ci: "7" })] },
		"Says it is a smart home device (Eve Energy)",
	],
	[
		"a HomeKit camera",
		{ services: [service("_hap._tcp", { md: "Cam 2", ci: "17" })] },
		"Says it is a camera (Cam 2)",
	],
	[
		"a HomeKit accessory of a kind that is only a word of the language",
		{ services: [service("_hap._tcp", { md: "Odd 1", ci: "constructor" })] },
		"Says it is a smart home device (Odd 1)",
	],
	[
		"a Hue bridge",
		{ services: [service("_hue._tcp", { modelid: "BSB002" })] },
		"Says it is a smart home device (Philips Hue BSB002)",
	],
	[
		"a Shelly",
		{ services: [service("_shelly._tcp", { app: "Plus1PM" })] },
		"Says it is a smart home device (Shelly Plus1PM)",
	],
	[
		"an ESPHome node",
		{ services: [service("_esphomelib._tcp")] },
		"Says it is a smart home device (ESPHome)",
	],
	[
		"a Synology NAS",
		{
			services: [
				service("_http._tcp", { vendor: "Synology", model: "DS920+" }),
			],
		},
		"Says it is a NAS (Synology DS920+)",
	],
	[
		"a Synology router",
		{
			services: [
				service("_http._tcp", { vendor: "Synology", model: "RT2600ac" }),
			],
		},
		"Says it is a router or access point (Synology RT2600ac)",
	],
	[
		"a QNAP NAS",
		{
			services: [
				service("_qdiscover._tcp", {
					model: "TS-453",
					displayModel: "TS-453D",
				}),
			],
		},
		"Says it is a NAS (QNAP TS-453D)",
	],
	["a plain web page", { services: [service("_http._tcp")] }, null],
])("reads the answer of %s", async (_name, device, words) => {
	for (const brief of [false, true]) {
		const { says } = await scan({ [ip]: box({ ...device, brief }) });
		const by = (kind: string) => says.find((o) => o[2] === kind)?.[3] ?? null;
		expect(
			inItsWords({
				kind: by("self-kind") as never,
				product: by("self-product"),
			}),
		).toBe(words);
	}
});

it.each([
	[
		{
			deviceType: "urn:schemas-upnp-org:device:ZonePlayer:1",
			manufacturer: "Sonos, Inc.",
			modelName: "Sonos One",
		},
		"Says it is a speaker (Sonos One)",
	],
	[
		{
			deviceType: "urn:schemas-upnp-org:device:InternetGatewayDevice:2",
			manufacturer: "AVM",
			modelName: "FRITZ!Box",
		},
		"Says it is a router or access point (AVM FRITZ!Box)",
	],
	[
		{
			deviceType: "urn:schemas-upnp-org:device:MediaRenderer:1",
			manufacturer: "Samsung Electronics",
			modelName: "UE55",
			modelDescription: "Samsung TV DMR",
		},
		"Says it is a TV (Samsung Electronics UE55)",
	],
	[
		{
			deviceType: "urn:schemas-upnp-org:device:Basic:1",
			manufacturer: "UGREEN",
			modelName: "DXP4800 &amp; more",
		},
		"Says it is a NAS (UGREEN DXP4800 & more)",
	],
	// A program on a server, not the server.
	[
		{
			deviceType: "urn:schemas-upnp-org:device:MediaServer:1",
			manufacturer: "Plex, Inc.",
			modelName: "Plex Media Server",
		},
		null,
	],
])("reads the UPnP description of %o", async (fields, words) => {
	const { says, lab } = await scan({
		[ip]: box(
			{ upnp: { location: `http://${ip}:1400/xml/device.xml` } },
			{
				1400: (probe) =>
					probe.path === "/xml/device.xml" ? xml(fields) : null,
			},
		),
	});
	const by = (kind: string) => says.find((o) => o[2] === kind)?.[3] ?? null;
	expect(
		inItsWords({ kind: by("self-kind") as never, product: by("self-product") }),
	).toBe(words);
	expect(says.every(([, source]) => source === "upnp")).toBe(true);
	expect([...lab.contacted]).toContain(ip);
});

it("asks only addresses that answered or that the home's servers know, inside the scope", async () => {
	const printer = box({
		host: "office",
		services: [service("_ipp._tcp", { ty: "Example P1" })],
	});
	const silent = { ...printer, silent: true };
	const { lab, says, coverage } = await scan(
		{
			[ip]: printer,
			"192.168.1.21": silent,
			"192.168.1.22": silent,
			"192.168.1.23": printer,
			"10.0.0.9": printer,
		},
		{
			scope: { ...scope, excluded: ["192.168.1.23/32"] },
			known: ["192.168.1.21", "192.168.1.23", "10.0.0.9"],
		},
	);
	expect([...new Set(lab.asked)].sort()).toEqual([
		"192.168.1.20:1900",
		"192.168.1.20:5353",
		"192.168.1.21:1900",
		"192.168.1.21:5353",
	]);
	expect(says).toContainEqual([ip, "mdns", "self-name", "office"]);
	// No port of it answers, but it spoke.
	expect(coverage.answered.sort()).toEqual([ip, "192.168.1.21"]);
	expect(coverage.unanswered).toContain("192.168.1.22");
});

it("counts every question as a contact, at the run's pace, and asks nobody without a way to", async () => {
	const device = box({
		services: [service("_ipp._tcp", { ty: "Example P1" })],
	});
	const one = { ...scope, ranges: [{ ...scope.ranges[0], cidr: `${ip}/32` }] };
	// Six ports and one look-up, so the first question is the eighth contact.
	const spent = await scan(
		{ [ip]: device },
		{ scope: one, budget: { maxContacts: 7 } },
	);
	expect(spent.lab.asked).toEqual([]);
	expect(spent.run.status).toBe("budget-exhausted");
	const started = Date.now();
	const paced = await scan(
		{ [ip]: device },
		{ scope: one, budget: { perHostDelayMs: 20 } },
	);
	expect(paced.lab.asked).toHaveLength(3);
	// Six ports and three questions: eight pauses.
	expect(Date.now() - started).toBeGreaterThanOrEqual(8 * 20 - 10);
	const { ask: _ask, ...mute } = simulatedLab({ [ip]: device });
	const { observations } = await runDiscovery({
		scope: one,
		seeds: [],
		ports: [],
		signal: new AbortController().signal,
		transport: mute,
		budget: { perHostDelayMs: 0 },
	});
	expect(observations.every(({ source }) => source === "tcp")).toBe(true);
});

const query = dnsQuery(0x1234, [
	{ name: ["_ipp", "_tcp", "local"], type: dnsTypes.ptr },
]);
const good = spoken(query, [
	{
		name: ["_ipp", "_tcp", "local"],
		type: dnsTypes.ptr,
		target: ["One", "_ipp", "_tcp", "local"],
	},
	{
		name: ["One", "_ipp", "_tcp", "local"],
		type: dnsTypes.txt,
		text: ["ty=P1"],
	},
]);
const changed = (change: (bytes: Uint8Array) => void): Uint8Array => {
	const bytes = Uint8Array.from(good);
	change(bytes);
	return bytes;
};
/** One PTR record whose name is these bytes. */
const named = (...name: number[]): Uint8Array =>
	Uint8Array.from([
		0x12,
		0x34,
		0x84,
		0,
		0,
		0,
		0,
		1,
		0,
		0,
		0,
		0,
		...name,
		0,
		12,
		0,
		1,
		0,
		0,
		0,
		1,
		0,
		1,
		0,
	]);

it("reads an answer with compressed names", () => {
	expect(good.some((byte) => byte >= 0xc0)).toBe(true);
	expect(dnsAnswer(good, 0x1234)).toMatchObject([
		{ target: ["One", "_ipp", "_tcp", "local"] },
		{ name: ["One", "_ipp", "_tcp", "local"], text: ["ty=P1"] },
	]);
	expect(dnsAnswer(named(1, 97, 0), 0x1234)).toHaveLength(1);
});

it.each<[string, Uint8Array]>([
	["of another transaction", changed((b) => b.set([0x12, 0x35]))],
	["that is a question", changed((b) => b.set([0, 0], 2))],
	["that reports an error", changed((b) => b.set([0x84, 3], 2))],
	["with more records than it has", changed((b) => b.set([0, 9], 6))],
	["with thousands of records", changed((b) => b.set([255, 255], 6))],
	["with a name that points at itself", named(0xc0, 12)],
	["with a name that points forward", named(0xc0, 14)],
	["with names that point at each other", named(1, 97, 0xc0, 12)],
	["with a pointer into the header", named(0xc0, 2)],
	["with an unknown label type", named(0x80, 1)],
	["with a name that runs out of it", named(63, 97)],
	[
		"with a name longer than 255",
		named(
			...Array(5)
				.fill([63, ...Array(63).fill(97)])
				.flat(),
			0,
		),
	],
	["cut off in the middle", good.slice(0, good.length - 3)],
	["cut off in the header", good.slice(0, 11)],
	[
		"larger than a message can be",
		Uint8Array.from([...good, ...Array(maxDnsBytes)]),
	],
])("drops an answer %s", async (_name, bytes) => {
	expect(dnsAnswer(bytes, 0x1234)).toBeNull();
	// The run goes on, and nothing of it is kept.
	const { says, run } = await scan({
		[ip]: { ports: {}, udp: (port) => (port === 5353 ? [bytes] : []) },
	});
	expect(says).toEqual([]);
	expect(run.status).toBe("completed");
});

it.each([
	[
		"a control character and a line break",
		"Bro\u0007ther\nP1",
		"Brother P1".replace("Bro", "Bro "),
	],
	["a text that turns the line around", "P1 \u202egnp", null],
	["a letter nobody sees", "P1 \u3164 Pro", null],
	["a hidden hyphen", "P1\u00adPro", null],
	["marks piled up", "P1 a\u0301\u0302\u0303b", null],
	["a letter with two marks", "P1 a\u0323\u0302b", "P1 a\u0323\u0302b"],
	["markup", "<img src=x onerror=alert(1)>", null],
	["a link", "Visit http://evil.example", null],
	["a key", "sk-abcdefghijklmnop1234567890", null],
	["a MAC address", "P1 A4:AE:11:00:00:01", null],
	["a MAC address without marks", "P1 a4ae11000001", null],
	["a text without end", "a".repeat(200), null],
])("keeps the kind and handles %s in the product", async (_name, ty, product) => {
	const { says, observations } = await scan({
		[ip]: box({
			host: ty.slice(0, 63),
			services: [service("_ipp._tcp", { ty })],
		}),
	});
	expect(says).toContainEqual([ip, "mdns", "self-kind", "Printer"]);
	expect(says.find((o) => o[2] === "self-product")?.[3] ?? null).toBe(product);
	if (!product) expect(JSON.stringify(observations)).not.toContain(ty);
});

it("keeps only a few of the answers of a device that never stops", () => {
	const records = Array.from({ length: 90 }, (_, n) => ({
		name: ["_ipp", "_tcp", "local"],
		type: dnsTypes.ptr,
		target: [`p${n}`, "_ipp", "_tcp", "local"],
	}));
	const answer = dnsAnswer(spoken(query, records), 0x1234) ?? [];
	expect(answer).toHaveLength(90);
	expect(dnsAnswer(spoken(query, [...records, ...records]), 0x1234)).toBeNull();
	expect(hear(answer, ip).services.get("_ipp._tcp")?.size).toBe(6);
	// A field named like something every object has is only a field.
	const odd = hear(
		[
			{
				name: ["One", "_ipp", "_tcp", "local"],
				type: dnsTypes.txt,
				text: ["__proto__=x", "constructor=y", "ty=P1"],
			},
		],
		ip,
	);
	expect(describeDevice(odd)).toMatchObject({ kind: "Printer", product: "P1" });
});

it.each([
	["another device", "http://192.168.1.99/d.xml"],
	["the internet", "http://evil.example/d.xml"],
	["the hub itself", "http://127.0.0.1/d.xml"],
	["this device, but only at first sight", `http://${ip}@evil.example/d.xml`],
	["a name that starts like this device", `http://${ip}.evil.example/d.xml`],
	["a link that does something", `http://${ip}/reboot?now=1`],
	["a place above", `http://${ip}/a/../b.xml`],
	["another protocol", `https://${ip}/d.xml`],
	["a port that is none", `http://${ip}:99999/d.xml`],
])("never fetches a description at %s", async (_name, location) => {
	expect(descriptionAt(searchReply(location), ip)).toBeNull();
	const { says, lab } = await scan({
		[ip]: box(
			{ upnp: { location } },
			{ 80: () => xml({ deviceType: ":Printer:" }) },
		),
		"192.168.1.99": box({}, { 80: () => xml({ deviceType: ":Printer:" }) }),
	});
	expect(says).toEqual([]);
	expect(lab.contacted.has("192.168.1.99")).toBe(false);
});

it("takes only the answer to its own search", () => {
	const at = `http://${ip}/d.xml`;
	expect(descriptionAt(searchReply(at), ip)).toEqual({
		port: 80,
		path: "/d.xml",
	});
	expect(descriptionAt(searchReply(at, "ssdp:all"), ip)).toBeNull();
	expect(
		descriptionAt(
			new TextEncoder().encode(`NOTIFY * HTTP/1.1\r\nLOCATION: ${at}\r\n\r\n`),
			ip,
		),
	).toBeNull();
	expect(
		descriptionAt(searchReply(`${at}${" ".repeat(3_000)}`), ip),
	).toBeNull();
});

it.each([
	[
		"a redirect to another device",
		{
			...page("", "", 302, { location: "http://192.168.1.99/d.xml" }),
			body: description({ deviceType: ":Printer:" }),
		},
	],
	[
		"entities of its own",
		{
			...page(""),
			body: description(
				{ deviceType: ":Printer:", modelName: "&x;" },
				'<!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]>',
			),
		},
	],
	[
		"an oversized document",
		{
			...page(""),
			body: `${" ".repeat(70_000)}${description({ deviceType: ":Printer:" })}`,
		},
	],
	["something else", page("Welcome")],
])("does nothing with a description that is %s", async (_name, reply) => {
	const { says, lab } = await scan({
		[ip]: box(
			{ upnp: { location: `http://${ip}/d.xml` } },
			{ 80: () => reply },
		),
		"192.168.1.99": box({}, { 80: () => xml({ deviceType: ":Printer:" }) }),
	});
	expect(says).toEqual([]);
	expect(lab.contacted.has("192.168.1.99")).toBe(false);
	expect(readDescription(description({ modelName: "P1" }))).toBeNull();
});

it("leaves the names a document invents as they are", () => {
	expect(
		readDescription(
			description({ deviceType: "x", modelName: "A&constructor;&amp;B" }),
		),
	).toMatchObject({ modelName: "A&constructor;&B" });
});

// ---- The real sockets, on this machine alone ----

async function listener(
	answer: (socket: Socket, message: Buffer, port: number) => void,
	port = 0,
): Promise<number> {
	const socket = createSocket("udp4");
	socket.on("message", (message, from) => answer(socket, message, from.port));
	await new Promise<void>((resolve) => socket.bind(port, "127.0.0.1", resolve));
	onTestFinished(() => void socket.close());
	return socket.address().port;
}
const send = (port: number, timeoutMs = 400) =>
	askDirectly({
		ip: "127.0.0.1",
		// Only a test may name another port: 5353 itself is taken on most computers.
		port: port as 1900,
		payload: query,
		timeoutMs,
		signal: new AbortController().signal,
	});

it("sends one datagram from a port of its own and collects a few answers", async () => {
	const from: number[] = [];
	const port = await listener((socket, _message, sender) => {
		from.push(sender);
		for (let n = 0; n < 40; n++) socket.send(good, sender, "127.0.0.1");
	});
	const replies = await send(port);
	expect(replies).toHaveLength(8);
	expect(dnsAnswer(replies[0], 0x1234)).toHaveLength(2);
	expect(from).toHaveLength(1);
	expect([5353, 1900]).not.toContain(from[0]);
});

it("does not take an answer from another address, or one too large, and ends on time", async () => {
	const port = await listener((socket, _message, sender) =>
		socket.send(good, sender, "127.0.0.1"),
	);
	// The answer comes from 127.0.0.1, which is not who was asked.
	const elsewhere = await askDirectly({
		ip: "localhost",
		port: port as 1900,
		payload: query,
		timeoutMs: 100,
		signal: new AbortController().signal,
	});
	expect(elsewhere).toEqual([]);
	const large = await listener((socket, _message, sender) =>
		socket.send(new Uint8Array(maxDnsBytes + 1), sender, "127.0.0.1"),
	);
	const started = Date.now();
	expect(await send(large, 100)).toEqual([]);
	expect(Date.now() - started).toBeLessThan(2_000);
	const gone = new AbortController();
	gone.abort();
	expect(
		await askDirectly({
			ip: "127.0.0.1",
			port: 5353,
			payload: query,
			timeoutMs: 60_000,
			signal: gone.signal,
		}),
	).toEqual([]);
});

it("refuses to send anywhere but to a private address", () => {
	for (const to of [
		"224.0.0.251",
		"239.255.255.250",
		"255.255.255.255",
		"8.8.8.8",
		"127.0.0.1",
	])
		expect(() =>
			nodeTransport.ask?.({
				ip: to,
				port: 5353,
				payload: query,
				timeoutMs: 10,
				signal: new AbortController().signal,
			}),
		).toThrow(/non-private/);
});
