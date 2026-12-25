import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { effectLines, RangeConfirm, RangeList } from "./approved-ranges";
import type { RangeLists } from "./connections";

const at = "2030-01-01T12:00:00.000Z";
const effect = {
	cidr: "192.168.50.20/32",
	exceptionAdded: true,
	stillCoveredBy: [],
	stops: [{ id: "a", name: "<b>Radarr</b>" }],
	keeps: [],
	unknown: [],
};

it("lists who approved each network and what is never contacted", () => {
	const list = (lists: RangeLists) =>
		renderToStaticMarkup(
			<RangeList
				lists={lists}
				userId="owner"
				busy={false}
				onChange={() => {}}
				onLift={() => {}}
			/>,
		);
	const html = list({
		approvedRanges: [
			{
				cidr: "192.168.50.0/24",
				kind: "lan",
				confirmedAt: at,
				approvedBy: "owner",
			},
			{
				cidr: "100.64.1.0/24",
				kind: "tailscale",
				confirmedAt: at,
				approvedBy: "u-2",
			},
		],
		exceptions: [{ cidr: "192.168.50.20/32", addedAt: at, addedBy: "owner" }],
	});
	expect(html).toContain("Approved by you on");
	expect(html).toContain("Approved by another administrator on");
	expect(html).not.toContain("u-2");
	expect(html).toContain(
		'aria-label="Remove the approval for 192.168.50.0/24"',
	);
	expect(html).toContain('aria-label="Never contact 192.168.50.0/24"');
	expect(html).toContain('aria-label="Allow 192.168.50.20 again"');
	expect(list({ approvedRanges: [], exceptions: [] })).toContain(
		"Starting a scan approves the ranges you enter.",
	);
});

it("names the connections a change stops and keeps before the owner confirms", () => {
	const html = renderToStaticMarkup(
		<RangeConfirm
			change="never-contact"
			effect={effect}
			busy={false}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(html).toContain("Never contact 192.168.50.20?");
	expect(html).toContain(
		"These connections stop: “&lt;b&gt;Radarr&lt;/b&gt;”.",
	);
	const removed = effectLines("withdraw", {
		...effect,
		cidr: "192.168.0.0/16",
		exceptionAdded: false,
		stops: [],
		keeps: [{ id: "b", name: "NAS" }],
		stillCoveredBy: ["192.168.50.0/24"],
	}).join(" ");
	expect(removed).toContain("Scans stop in 192.168.0.0/16");
	expect(removed).toContain("No saved connection stops.");
	expect(removed).toContain("These keep working: “NAS”.");
	expect(removed).toContain("Still approved inside it: 192.168.50.0/24.");
	// Two connections by one name are one question.
	const unclear = { id: "c", name: "Radarr", host: "radarr.home.example" };
	expect(
		effectLines("never-contact", {
			...effect,
			unknown: [unclear, { ...unclear, id: "d" }],
		}).filter((line) => line.includes("radarr.home.example")),
	).toEqual([
		"Ancharr cannot tell where radarr.home.example leads. Remove that connection if it is this device.",
	]);
	expect(effectLines("withdraw", effect)[0]).toContain(
		"A wider network you approved also covers 192.168.50.20",
	);
});
