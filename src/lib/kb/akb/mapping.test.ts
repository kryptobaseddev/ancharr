import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseKnowledgeArchive } from "../archive";
import { archiveToEntries, nameProblems, planMirror } from "./mapping";

/** The repo's synthetic inventory template, plus one synthetic fact. */
function fixture() {
	const inventory = JSON.parse(
		readFileSync(
			join(process.cwd(), "kb/templates/inventory.example.json"),
			"utf8",
		),
	);
	return parseKnowledgeArchive({
		version: 1,
		inventory,
		facts: [
			{
				slug: "backup-window",
				category: "runbook",
				title: "Backup window",
				summary: "Backups run nightly.",
				content: "The NAS backs up at night.",
				tags: ["backup"],
				source: "user",
				confidence: "verified",
				hostId: "nas-main",
			},
		],
	});
}

it("maps the fixture to akb entries deterministically, field for field", () => {
	const entries = archiveToEntries(fixture());
	expect(archiveToEntries(fixture())).toEqual(entries);
	expect(entries).toEqual([
		{
			key: "fact.backup-window",
			kind: "article",
			title: "Backup window",
			tags: ["backup"],
			data: {
				summary: "Backups run nightly.",
				body: "The NAS backs up at night.",
				category: "runbook",
				source: "user",
				host: "nas-main",
			},
		},
		{
			key: "host.nas-main",
			kind: "host",
			title: "Primary NAS",
			data: {
				hostname: "nas-main",
				name: "Primary NAS",
				role: "Media Storage & Docker Host",
				ip: "192.168.1.10",
				os: "Linux / Docker",
				url: "https://nas.home.example.com",
			},
		},
		{
			key: "network.primary",
			kind: "network",
			title: "Home network",
			data: expect.objectContaining({
				name: "primary",
				owner: "example-user",
				domain: "home.example.com",
				subnet: "192.168.1.0/24",
				gateway: expect.objectContaining({ ip: "192.168.1.1" }),
				dns: expect.objectContaining({ provider: "Technitium DNS" }),
			}),
		},
		{
			key: "service.nas-main.ancharr",
			kind: "service",
			title: "Ancharr Hub",
			data: {
				service_id: "ancharr",
				name: "Ancharr Hub",
				category: "Infra",
				host: "nas-main",
				ip: "192.168.1.10",
				port: 3000,
				domain: "ancharr.home.example.com",
				url: "https://ancharr.home.example.com",
				desc: "AI-native homelab & *arr command center",
			},
		},
	]);
});

it("skips only the entries akb would refuse, and names why", () => {
	const archive = fixture();
	archive.inventory.hosts = [
		...(archive.inventory.hosts ?? []),
		{ id: "NAS", name: "Upper NAS", role: "Storage", ip: "192.0.2.1" },
		{ id: "nas", name: "Lower NAS", role: "Storage", ip: "192.0.2.2" },
		{ id: "arr-v2", name: "Arr box", role: "Media", ip: "192.0.2.3" },
	];
	archive.facts = [
		...archive.facts,
		{
			slug: "upgrade",
			category: "planned",
			title: "Upgrade to v2",
			summary: "s",
			content: "c",
		},
		{
			slug: "backup",
			category: "runbook",
			title: "Backup 2026",
			summary: "s",
			content: "c",
		},
		{
			slug: "tagged",
			category: "runbook",
			title: "Tagged",
			summary: "s",
			content: "c",
			tags: ["2026"],
		},
	];
	const { bundle, skipped } = planMirror(archive);
	expect(skipped).toEqual([
		{ key: "fact.backup", reason: "versioned-name" },
		{ key: "fact.tagged", reason: "versioned-name" },
		{ key: "fact.upgrade", reason: "versioned-name" },
		{ key: "host.arr-v2", reason: "versioned-name" },
		{ key: "host.nas", reason: "collision" },
		{ key: "host.nas", reason: "collision" },
	]);
	expect(bundle.entries.map((e) => e.key)).toEqual([
		"fact.backup-window",
		"host.nas-main",
		"network.primary",
		"service.nas-main.ancharr",
	]);
});

it("skips services that share a host and name", () => {
	const archive = fixture();
	const [ancharr] = archive.inventory.services ?? [];
	archive.inventory.services = [
		ancharr,
		{ ...ancharr, id: "ancharr-copy", name: "ANCHARR HUB" },
	];
	expect(planMirror(archive).skipped).toEqual([
		{ key: "service.nas-main.ancharr", reason: "duplicate" },
		{ key: "service.nas-main.ancharr-copy", reason: "duplicate" },
	]);
});

it("accepts a release named mid-title, as akb does, and refuses one at the end", () => {
	const title = (t: string) =>
		nameProblems([{ key: "fact.os", kind: "article", title: t, data: {} }]).map(
			(p) => p.found,
		);
	expect(title("Ubuntu 22.04 VM")).toEqual([]);
	expect(title("Proxmox 8.2 notes")).toEqual([]);
	expect(title("Plex 1.40")).toEqual(["1.40"]);
	expect(title("Docker 27 on Win11")).toEqual([]);
});

it("finds no versioned or dated names in the fixture, and flags them elsewhere", () => {
	expect(nameProblems(archiveToEntries(fixture()))).toEqual([]);
	expect(
		nameProblems([
			{ key: "host.nas-v2", kind: "host", title: "NAS at 192.0.2.7", data: {} },
			{
				key: "fact.plan",
				kind: "article",
				title: "Plan",
				tags: ["2026-12-20"],
				data: {},
			},
		]),
	).toEqual([
		{ key: "host.nas-v2", field: "key", value: "host.nas-v2", found: "v2" },
		{
			key: "host.nas-v2",
			field: "title",
			value: "NAS at 192.0.2.7",
			found: "192.0.2",
		},
		{ key: "fact.plan", field: "tag", value: "2026-12-20", found: "2026" },
	]);
});

it("keeps kinds in their own key namespaces, so a fact never collides with a host or service", () => {
	const archive = fixture();
	archive.inventory.hosts = [
		...(archive.inventory.hosts ?? []),
		{ id: "nas", name: "NAS", role: "Storage", ip: "192.0.2.4" },
		{ id: "plex", name: "Plex box", role: "Media", ip: "192.0.2.5" },
	];
	archive.inventory.services = [
		...(archive.inventory.services ?? []),
		{
			id: "backup",
			name: "Backup",
			host: "nas",
			category: "Storage",
			ip: "192.0.2.4",
			port: 8200,
			url: "http://192.0.2.4:8200",
		},
	];
	const fact = (slug: string) => ({
		slug,
		category: "runbook" as const,
		title: "Notes",
		summary: "s",
		content: "c",
	});
	archive.facts = [fact("home-network"), fact("nas-backup"), fact("plex")];
	const { bundle, skipped } = planMirror(archive);
	expect(skipped).toEqual([]);
	expect(bundle.entries.map((e) => e.key)).toEqual(
		expect.arrayContaining([
			"fact.home-network",
			"network.primary",
			"fact.nas-backup",
			"service.nas.backup",
			"fact.plex",
			"host.plex",
		]),
	);
});
