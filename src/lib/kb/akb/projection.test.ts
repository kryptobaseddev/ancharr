import { expect, it, vi } from "vitest";
import { type KnowledgeArchive, KnowledgeValidationError } from "../archive";
import { decodePrimary, primaryBundle } from "./primary-mapping.server";
import { mergeArchive, projectArchive } from "./projection.server";

vi.mock("../engine.server", () => {
	throw new Error("Projection must not load the legacy database engine");
});

const empty: KnowledgeArchive = { version: 1, inventory: {}, facts: [] };
const host = { id: "NAS_1", name: "Storage", role: "NAS", ip: "192.0.2.5" };
const router = {
	id: "router",
	name: "Router",
	role: "Gateway",
	ip: "192.0.2.1",
};
const service = {
	id: "files",
	name: "Files",
	ip: host.ip,
	port: 443,
	category: "Storage",
	url: "https://files.example.test",
};
const link = { from: router.id, to: host.id, label: "Uplink" };
const fact = {
	slug: "restore",
	category: "runbook",
	title: "Restore",
	summary: "From backups",
	content: "Verify the last backup",
} as const;
const forward = { external: 443, target: host.ip, service: "Files" };

function fixture(): KnowledgeArchive {
	return {
		version: 1,
		inventory: {
			updated: "2026-12-20",
			owner: "Example",
			domain: "example.test",
			network: {
				subnet: "192.0.2.0/24",
				gateway: { ip: router.ip, device: "Router", portForwards: [forward] },
				dns: { primary: router.ip, provider: "Internal", sslCert: "Local" },
			},
			hosts: [
				{
					...host,
					aliasIps: ["192.0.2.6"],
					os: "Linux",
					url: service.url,
					ssh: "ssh storage",
					hardware: { cpu: "example" },
					probe: { type: "ping" },
					volumes: [{ name: "Data (A)", raid: "mirror" }, { name: "System" }],
					drives: [{ bay: "Bay #1", model: "Example" }],
				},
				router,
			],
			services: [
				{
					...service,
					host: host.id,
					desc: "Share",
					container: "app",
					probe: { port: 443 },
				},
			],
			links: [link],
		},
		facts: [
			{
				...fact,
				source: "user",
				confidence: "planned",
				tags: ["data"],
				hostId: host.id,
				serviceId: service.id,
			},
			{ ...fact, slug: "archive" },
		],
	};
}

it("projects stable IDs, dates and public defaults from an actual AKB bundle", () => {
	const archive = decodePrimary(primaryBundle(fixture()).entries);
	const snapshot = projectArchive(archive);
	const updatedAt = new Date("2026-12-20T00:00:00Z");
	expect(snapshot.network).toStrictEqual({
		id: "primary",
		owner: "Example",
		domain: "example.test",
		subnet: "192.0.2.0/24",
		gatewayIp: router.ip,
		gatewayDevice: "Router",
		dhcpPool: "",
		primaryDns: router.ip,
		secondaryDns: "",
		dnsProvider: "Internal",
		wildcardTarget: "",
		sslSummary: "Local",
		portForwards: [forward],
		updatedAt,
	});
	expect(snapshot.hosts[0]).toMatchObject({
		...host,
		adminUrl: service.url,
		sshCommand: "ssh storage",
		os: "Linux",
		mac: null,
		hardware: { cpu: "example" },
		probe: { type: "ping" },
		aliasIps: ["192.0.2.6"],
		volumes: [
			{
				id: "NAS_1:data-a",
				hostId: host.id,
				raid: "mirror",
				state: "healthy",
				updatedAt,
			},
			{ id: "NAS_1:system", raid: "", filesystem: "", capacity: "", note: "" },
		],
		drives: [
			{
				id: "NAS_1:bay-1",
				hostId: host.id,
				status: "healthy",
				model: "Example",
				updatedAt,
			},
		],
		createdAt: null,
		updatedAt,
	});
	expect(snapshot.hosts[1]).toStrictEqual({
		...router,
		aliasIps: [],
		mac: null,
		os: null,
		adminUrl: null,
		sshCommand: null,
		status: "online",
		statusNote: "",
		hardware: {},
		probe: {},
		volumes: [],
		drives: [],
		createdAt: null,
		updatedAt,
	});
	expect(snapshot.services).toStrictEqual([
		{
			...service,
			hostId: host.id,
			providerId: null,
			domain: null,
			containerName: "app",
			description: "Share",
			probe: { port: 443 },
			createdAt: null,
			updatedAt,
		},
	]);
	expect(snapshot.links).toStrictEqual([
		{
			id: "router->NAS_1:network",
			fromHostId: router.id,
			toHostId: host.id,
			linkType: "network",
			label: link.label,
			updatedAt,
		},
	]);
	expect(snapshot.facts).toStrictEqual([
		{
			...archive.facts[1],
			id: "fact-archive",
			source: "seed",
			confidence: "verified",
			tags: [],
			hostId: null,
			serviceId: null,
			createdAt: null,
			updatedAt,
		},
		{ ...archive.facts[0], id: "fact-restore", createdAt: null, updatedAt },
	]);
	expect(snapshot).toStrictEqual(projectArchive(archive));
	snapshot.facts[1].tags.push("changed");
	snapshot.hosts[0].hardware.cpu = "changed";
	expect(archive).toStrictEqual(fixture());
});

it("leaves missing network and unknown revision dates unset", () => {
	expect(projectArchive(empty)).toStrictEqual({
		network: null,
		hosts: [],
		services: [],
		links: [],
		facts: [],
	});
	for (const updated of [undefined, "unknown", "2026-12-20T01:00:00"]) {
		expect(
			projectArchive({ ...empty, inventory: { owner: "Owner", updated } })
				.network,
		).toMatchObject({
			owner: "Owner",
			subnet: "",
			portForwards: [],
			updatedAt: null,
		});
	}
});

it("merges in place by identity, preserves omitted columns and appends new rows without mutating inputs", () => {
	const base = fixture();
	const patch: KnowledgeArchive = {
		version: 1,
		inventory: {
			network: { dns: { secondary: host.ip }, gateway: { device: "New" } },
			hosts: [
				{
					...host,
					os: undefined,
					status: "offline",
					volumes: [{ name: "Data (A)", note: "Moved" }],
					drives: [{ bay: "Bay #1", status: "offline" }, { bay: "Bay #2" }],
				},
				{ ...host, id: "nas_1", ip: "192.0.2.8" },
			],
			services: [{ ...service, port: 8000 }],
			links: [
				{ ...link, label: "Renamed", type: "network" },
				{ ...link, type: "VPN" },
			],
		},
		facts: [
			{ ...fact, content: "New" },
			{ ...fact, slug: "check", hostId: router.id, serviceId: service.id },
		],
	};
	const original = structuredClone(patch);
	const result = mergeArchive(base, patch);
	expect(result.inventory.network).toStrictEqual({
		...base.inventory.network,
		gateway: { ...base.inventory.network?.gateway, device: "New" },
		dns: { ...base.inventory.network?.dns, secondary: host.ip },
	});
	expect(result.inventory.hosts).toStrictEqual([
		{
			...base.inventory.hosts?.[0],
			status: "offline",
			volumes: [
				{ name: "Data (A)", raid: "mirror", note: "Moved" },
				{ name: "System" },
			],
			drives: [
				{ bay: "Bay #1", model: "Example", status: "offline" },
				{ bay: "Bay #2" },
			],
		},
		router,
		patch.inventory.hosts?.[1],
	]);
	expect(result.inventory.services).toStrictEqual([
		{ ...base.inventory.services?.[0], port: 8000 },
	]);
	expect(result.inventory.links).toStrictEqual(patch.inventory.links);
	expect(result.facts).toStrictEqual([
		{ ...base.facts[0], content: "New" },
		base.facts[1],
		patch.facts[1],
	]);
	expect(JSON.stringify(decodePrimary(primaryBundle(result).entries))).toBe(
		JSON.stringify(result),
	);
	expect(mergeArchive(result, patch)).toStrictEqual(result);
	expect(base).toStrictEqual(fixture());
	expect(patch).toStrictEqual(original);
});

it("distinguishes omitted collections from empty ones and permits explicit clears of JSON columns", () => {
	expect(mergeArchive(empty, empty)).toStrictEqual(empty);
	const arrays = {
		...empty,
		inventory: { hosts: [], services: [], links: [] },
	};
	expect(mergeArchive(empty, arrays)).toStrictEqual(arrays);
	expect(mergeArchive(fixture(), arrays)).toStrictEqual(fixture());
	const result = mergeArchive(fixture(), {
		version: 1,
		inventory: {
			hosts: [{ ...host, aliasIps: [], volumes: [] }],
			network: { gateway: { portForwards: [] } },
		},
		facts: [{ ...fact, tags: [] }],
	});
	expect(result.inventory.hosts?.[0].aliasIps).toStrictEqual([]);
	expect(result.inventory.hosts?.[0].volumes).toStrictEqual(
		fixture().inventory.hosts?.[0].volumes,
	);
	expect(result.inventory.network?.gateway?.portForwards).toStrictEqual([]);
	expect(result.facts[0].tags).toStrictEqual([]);
});

it("refuses duplicate rows, invalid references and lossy projected IDs before publication", () => {
	const dup = { ...empty, facts: [fact, fact] };
	const bad: KnowledgeArchive[] = [
		dup,
		{ ...empty, facts: [{ ...fact, hostId: "missing" }] },
		{ ...empty, facts: [{ ...fact, serviceId: "missing" }] },
		{ ...empty, inventory: { services: [{ ...service, host: "missing" }] } },
		{ ...empty, inventory: { links: [{ ...link, from: "missing" }] } },
		{ ...empty, inventory: { hosts: [host, host] } },
		{ ...empty, inventory: { services: [service, service] } },
		{ ...empty, inventory: { links: [link, { ...link, type: "network" }] } },
		{ ...empty, inventory: { links: [{ ...link, type: "Network" }] } },
		{
			...empty,
			inventory: { hosts: [{ ...host, volumes: [{ name: "data-a" }] }] },
		},
		{
			...empty,
			inventory: { hosts: [{ ...host, drives: [{ bay: "bay-1" }] }] },
		},
		{ ...empty, inventory: { hosts: [{ ...host, drives: [{ bay: "!" }] }] } },
		{
			...empty,
			inventory: { hosts: [{ ...host, hardware: { password: "fake" } }] },
		},
		{ ...empty, inventory: { services: [{ ...service, port: 0 }] } },
	];
	for (const patch of bad)
		expect(() => mergeArchive(fixture(), patch)).toThrow(
			KnowledgeValidationError,
		);
	expect(() => mergeArchive(dup, empty)).toThrow(KnowledgeValidationError);
	expect(() => projectArchive(dup)).toThrow(KnowledgeValidationError);
	const archive = fixture();
	archive.inventory.links?.push({ ...link, type: "Network" });
	expect(() => projectArchive(archive)).toThrow(KnowledgeValidationError);
});
