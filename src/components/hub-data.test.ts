import { expect, it } from "vitest";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import { type HubHost, needsAttention, sampleArchive } from "./hub-data";

const host = (extra: Partial<HubHost> = {}): HubHost => ({
	id: "nas",
	name: "Synthetic NAS",
	role: "Storage",
	ip: "192.168.1.42",
	status: "online",
	...extra,
});

it("keeps the statically typed sample archive valid", () => {
	expect(parseKnowledgeArchive(sampleArchive)).toEqual(sampleArchive);
});

it("flags an exact warning status on the host, a volume or a drive, in any case", () => {
	expect(needsAttention(host({ status: "warning" }))).toBe(true);
	expect(needsAttention(host({ status: " WARNING " }))).toBe(true);
	for (const status of ["Missing", "SMART: failing", "Predictive failure"])
		expect(needsAttention(host({ drives: [{ bay: "Bay 1", status }] }))).toBe(
			true,
		);
	expect(
		needsAttention(host({ volumes: [{ name: "Pool 1", state: "Warning" }] })),
	).toBe(true);
	expect(
		needsAttention(host({ drives: [{ bay: "Bay 1", status: "warning" }] })),
	).toBe(true);
});

it("reads good news as good news, as the briefing does", () => {
	for (const status of ["no failed disks", "not degraded", "Repaired"])
		expect(needsAttention(host({ status }))).toBe(false);
	for (const status of ["Rebuilding", "UNAVAIL", "error"])
		expect(needsAttention(host({ status }))).toBe(true);
});

it("keeps existing matches and does not flag warning-like free text", () => {
	expect(needsAttention(host({ status: "degraded" }))).toBe(true);
	expect(needsAttention(host())).toBe(false);
	for (const status of ["no warnings", "warnings: 0", "warning cleared"]) {
		expect(needsAttention(host({ status }))).toBe(false);
		expect(
			needsAttention(host({ volumes: [{ name: "Pool 1", state: status }] })),
		).toBe(false);
		expect(needsAttention(host({ drives: [{ bay: "Bay 1", status }] }))).toBe(
			false,
		);
	}
});
