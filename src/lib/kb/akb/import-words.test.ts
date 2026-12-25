import { expect, it } from "vitest";
import { describeSkipped, type Skipped } from "./import-words";

const entry = (ref: string, more: Partial<Skipped>): Skipped => ({
	ref,
	reason: "not valid: ip",
	record: {},
	...more,
});
const lost = (ref: string, name: string, because: string) =>
	entry(ref, {
		name,
		because,
		reason: `refers to ${because}, which is not imported`,
	});

it("names each cause once, the heaviest first, with everything it kept out", () => {
	expect(
		describeSkipped([
			entry("network:guest", {
				name: "Guest",
				reason: "only the primary network can be imported",
			}),
			entry("service:scan", {
				name: "Scanner",
				reason: "not valid: port, url",
			}),
			entry("host:printer", { name: "Office printer" }),
			lost("service:print", "Print queue", "host:printer"),
			lost("link:a", "LAN", "host:printer"),
			lost("fact:toner", "Change the toner", "service:print"),
			lost("fact:ink", "Order ink", "service:print"),
			lost("fact:lone", "Lone", "host:gone"),
		]),
	).toEqual([
		"Device “Office printer”: its address is not valid. 4 records that belong to it were left out too: service “Print queue”, link “LAN”, note “Change the toner” and 1 more.",
		"Network “Guest”: only the primary network can be imported.",
		"Service “Scanner”: its port and web address are not valid.",
		"The device “gone” was not in the old database. 1 record that belongs to it was left out: note “Lone”.",
	]);
});

it("counts every record behind an absent device, and what the lines do not show", () => {
	const orphan = (id: number): Skipped =>
		entry(`volume:${id}`, {
			name: `Disk ${id}`,
			reason: "its device (host:gone) was not in the old database",
		});
	expect(
		describeSkipped([
			...Array.from({ length: 59 }, (_, i) =>
				lost(`service:${i}`, `App ${i}`, "host:gone"),
			),
			lost("fact:deep", "Deep", "service:0"),
			orphan(1),
		]),
	).toEqual([
		"The device “gone” was not in the old database. 61 records that belong to it were left out: service “App 0”, service “App 1”, service “App 2” and 58 more.",
	]);
	const lines = describeSkipped([
		...Array.from({ length: 60 }, (_, i) =>
			entry(`host:${i}`, { name: `Host ${i}` }),
		),
		lost("service:a", "A", "host:59"),
		lost("service:b", "B", "host:59"),
	]);
	// Three records in the first line and four in the others, of 62.
	expect(lines).toHaveLength(6);
	expect(lines[0]).toContain("Device “Host 59”");
	expect(lines[5]).toBe("and 55 more in the file");
});

it.each([
	"password: hunter2",
	"pass\u200bword: hunter2",
	"pass\u034fword: hunter2",
	"Wi-Fi pw = hunter2",
	"wifi_pwd:hunter2",
	"Pass is hunter2",
	"passphrase：hunter2",
	"PSK: hunter2",
	"pin: 1234",
	"Key: 1234",
	"Passwort ist geheim",
])("hides %j", (name) => {
	expect(describeSkipped([entry("host:a", { name })])).toEqual([
		"Device with a hidden name: its address is not valid.",
	]);
});

it.each([
	"Monkey: one",
	"Keyboard",
	"Spinning disk",
	"👨‍👩‍👧 Family",
])("shows %j", (name) => {
	expect(describeSkipped([entry("host:a", { name })])[0]).toContain(
		`“${name}”`,
	);
});

it("says what a repeated record is, without its internal reference", () => {
	expect(
		describeSkipped([
			entry("host:h", { name: "Two", reason: "repeats another entry" }),
		]),
	).toEqual(["Device “Two”: another record has the same ID."]);
});

it("quotes old names on one line, cuts them at 128 characters and hides what looks like a key", () => {
	const [long, lines, secret, none, fields] = describeSkipped([
		entry("host:a", { name: "x".repeat(300) }),
		entry("host:b", { name: 'Bad\n\0"]; <b>name</b>' }),
		entry("host:c", { name: "password: hidden-value" }),
		entry("host:d", { name: 7 }),
		entry("host:e", { name: "E", reason: "not valid: somethingInternal" }),
	]);
	expect(long).toBe(`Device “${"x".repeat(127)}…”: its address is not valid.`);
	expect(lines).toBe('Device “Bad "]; <b>name</b>”: its address is not valid.');
	expect(secret).toBe("Device with a hidden name: its address is not valid.");
	expect(none).toBe("Device without a name: its address is not valid.");
	expect(fields).toBe("Device “E”: a detail is not valid.");
});

it("ends with records that point at each other", () => {
	expect(
		describeSkipped([
			lost("host:a", "A", "host:b"),
			lost("host:b", "B", "host:a"),
		]),
	).toHaveLength(2);
});
