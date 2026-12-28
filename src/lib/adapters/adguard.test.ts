import { expect, it } from "vitest";
import { type AdGuardRewrite, matchAdGuardA } from "./adguard";

const a = (name: string, address: string): AdGuardRewrite => ({
	name,
	type: "A",
	address,
});
const cname = (name: string, target: string): AdGuardRewrite => ({
	name,
	type: "CNAME",
	target,
});
const exception = (name: string, type: "A" | "AAAA" | "CNAME") => ({
	name,
	type,
	exception: true,
});

const cases: {
	name: string;
	query: string;
	rows: AdGuardRewrite[];
	expected: {
		kind: ReturnType<typeof matchAdGuardA>["kind"];
		rows: string[];
		addresses?: string[];
		target?: string;
	};
}[] = [
	{
		name: "disabled rows do not match",
		query: "app.home.lan",
		rows: [{ ...a("app.home.lan", "192.168.1.1"), disabled: true }],
		expected: { kind: "none", rows: [] },
	},
	{
		name: "wildcards cover every depth but not the apex",
		query: "a.b.home.lan",
		rows: [a("*.home.lan", "192.168.1.1")],
		expected: {
			kind: "answer",
			rows: ["*.home.lan"],
			addresses: ["192.168.1.1"],
		},
	},
	{
		name: "wildcards do not cover the apex",
		query: "home.lan",
		rows: [a("*.home.lan", "192.168.1.1")],
		expected: { kind: "none", rows: [] },
	},
	{
		name: "a wildcard CNAME precedes an exact A row",
		query: "app.home.lan",
		rows: [
			a("app.home.lan", "192.168.1.1"),
			cname("*.home.lan", "target.home.lan"),
		],
		expected: {
			kind: "cname",
			rows: ["*.home.lan"],
			target: "target.home.lan",
		},
	},
	{
		name: "an exact CNAME precedes a wildcard CNAME",
		query: "app.home.lan",
		rows: [
			cname("*.home.lan", "wild.home.lan"),
			cname("app.home.lan", "exact.home.lan"),
		],
		expected: {
			kind: "cname",
			rows: ["app.home.lan"],
			target: "exact.home.lan",
		},
	},
	{
		name: "exact A rows drop wildcard rows",
		query: "app.home.lan",
		rows: [a("*.home.lan", "192.168.1.1"), a("app.home.lan", "192.168.1.2")],
		expected: {
			kind: "answer",
			rows: ["app.home.lan"],
			addresses: ["192.168.1.2"],
		},
	},
	{
		name: "an exact real AAAA row does not hide a wildcard A answer",
		query: "app.home.lan",
		rows: [
			a("*.home.lan", "192.168.1.1"),
			{ name: "app.home.lan", type: "AAAA", address: "fd00::1" },
		],
		expected: {
			kind: "answer",
			rows: ["*.home.lan"],
			addresses: ["192.168.1.1"],
		},
	},
	{
		name: "a longer real AAAA wildcard does not hide an A wildcard",
		query: "app.internal.home.lan",
		rows: [
			a("*.home.lan", "192.168.1.1"),
			{ name: "*.internal.home.lan", type: "AAAA", address: "fd00::1" },
		],
		expected: {
			kind: "answer",
			rows: ["*.home.lan"],
			addresses: ["192.168.1.1"],
		},
	},
	{
		name: "an exact A answer precedes a wildcard AAAA exception",
		query: "app.home.lan",
		rows: [exception("*.home.lan", "AAAA"), a("app.home.lan", "192.168.1.2")],
		expected: {
			kind: "answer",
			rows: ["app.home.lan"],
			addresses: ["192.168.1.2"],
		},
	},
	{
		name: "the most specific matching wildcard wins",
		query: "app.internal.home.lan",
		rows: [
			a("*.home.lan", "192.168.1.1"),
			a("*.internal.home.lan", "192.168.1.2"),
		],
		expected: {
			kind: "answer",
			rows: ["*.internal.home.lan"],
			addresses: ["192.168.1.2"],
		},
	},
	{
		name: "only the first equally specific wildcard is used",
		query: "app.home.lan",
		rows: [a("*.home.lan", "192.168.1.1"), a("*.home.lan", "192.168.1.2")],
		expected: {
			kind: "answer",
			rows: ["*.home.lan"],
			addresses: ["192.168.1.1"],
		},
	},
	{
		name: "an exact A exception asks upstream instead of using a wildcard",
		query: "app.home.lan",
		rows: [a("*.home.lan", "192.168.1.1"), exception("app.home.lan", "A")],
		expected: { kind: "upstream", rows: ["app.home.lan"] },
	},
	{
		name: "an exact AAAA exception is an empty answer instead of a wildcard A",
		query: "app.home.lan",
		rows: [a("*.home.lan", "192.168.1.1"), exception("app.home.lan", "AAAA")],
		expected: { kind: "empty", rows: ["app.home.lan"] },
	},
	{
		name: "an exact A answer survives a sibling AAAA exception",
		query: "app.home.lan",
		rows: [exception("app.home.lan", "AAAA"), a("app.home.lan", "192.168.1.2")],
		expected: {
			kind: "answer",
			rows: ["app.home.lan", "app.home.lan"],
			addresses: ["192.168.1.2"],
		},
	},
	{
		name: "a real AAAA row without an A row is an empty A answer",
		query: "app.home.lan",
		rows: [{ name: "app.home.lan", type: "AAAA", address: "fd00::1" }],
		expected: { kind: "empty", rows: ["app.home.lan"] },
	},
	{
		name: "a CNAME target equal to the question asks upstream",
		query: "app.home.lan",
		rows: [cname("app.home.lan", "APP.HOME.LAN.")],
		expected: { kind: "upstream", rows: ["app.home.lan"] },
	},
	{
		name: "a wildcard pattern equal to its own answer asks upstream",
		query: "app.home.lan",
		rows: [cname("*.home.lan", "*.home.lan")],
		expected: { kind: "upstream", rows: ["*.home.lan"] },
	},
];

it.each(cases)("$name", ({ query, rows, expected }) => {
	const found = matchAdGuardA(query, rows);
	expect(found.kind).toBe(expected.kind);
	expect(found.rows.map((row) => row.name)).toEqual(expected.rows);
	if (expected.addresses) {
		expect(found.kind === "answer" ? found.addresses : []).toEqual(
			expected.addresses,
		);
	}
	if (expected.target) {
		expect(found.kind === "cname" ? found.target : "").toBe(expected.target);
	}
});
