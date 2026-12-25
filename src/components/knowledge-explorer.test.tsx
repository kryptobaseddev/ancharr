import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { type KnowledgeArchive, parseKnowledgeArchive } from "#/lib/kb/archive";
import {
	Inventory,
	inventorySearch,
	KnowledgeExplorer,
	KnowledgeImportReview,
	noteReturnFocus,
} from "./knowledge-explorer";
import {
	boundSummary,
	canConfirmKnowledgeImport,
	createImportRequestBody,
	MAX_IMPORT_BYTES,
	MAX_PREVIEW_ITEMS,
	prepareConfirmedImport,
	reviewKnowledgeImport,
	stageKnowledgeImport,
} from "./knowledge-import-review";

/** Isolated synthetic archive using RFC 5737 documentation addresses only. */
const baselineArchive: KnowledgeArchive = parseKnowledgeArchive({
	version: 1,
	inventory: {
		owner: "Synthetic Admin",
		domain: "lab.example",
		network: {
			subnet: "192.0.2.0/24",
			gateway: {
				ip: "192.0.2.1",
				device: "Lab Router",
				portForwards: [
					{ external: 443, target: "192.0.2.10:443", service: "Proxy" },
				],
			},
			dns: {
				primary: "192.0.2.11",
				provider: "Technitium",
				wildcardTarget: "192.0.2.10",
			},
		},
		hosts: [
			{
				id: "nas",
				name: "Archive NAS",
				role: "Storage",
				ip: "192.0.2.10",
				aliasIps: ["192.0.2.12"],
				os: "Linux",
				status: "online",
				statusNote: "Nominal",
				ssh: "ssh admin@192.0.2.10",
				volumes: [{ name: "Archive", raid: "RAID 5", state: "healthy" }],
				drives: [{ bay: "Bay 04", serial: "SYN04", status: "healthy" }],
			},
			{
				id: "gateway",
				name: "Gateway",
				role: "Router",
				ip: "192.0.2.1",
				status: "online",
			},
		],
		services: [
			{
				id: "media",
				name: "Media Library",
				category: "Media",
				host: "nas",
				ip: "192.0.2.10",
				port: 8080,
				domain: "media.lab.example",
				url: "https://media.lab.example",
				desc: "Synthetic media catalog",
			},
		],
		links: [
			{
				from: "gateway",
				to: "nas",
				label: "Core trunk",
				type: "uplink/core",
			},
		],
	},
	facts: [
		{
			slug: "mirror-first",
			category: "caveat",
			title: "Mirror before disk swap",
			summary: "Keep a verified copy before replacing a drive.",
			content:
				"Synthetic detailed runbook body that stays out of summary lists.",
			tags: ["storage"],
			source: "user",
			confidence: "verified",
			hostId: "nas",
			serviceId: "media",
		},
	],
});

function render(element: ReactElement) {
	return renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			{element}
		</QueryClientProvider>,
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

it("previews clean additions while preserving unlisted records and omitting unnecessary ack", () => {
	const incoming = parseKnowledgeArchive({
		version: 1,
		inventory: {
			hosts: [
				{
					id: "backup",
					name: "Backup Node",
					role: "Offsite target",
					ip: "192.0.2.40",
				},
			],
			services: [
				{
					id: "sync",
					name: "Backup Sync",
					category: "Storage",
					host: "backup",
					ip: "192.0.2.40",
					port: 8384,
					url: "https://sync.lab.example",
				},
			],
			links: [{ from: "nas", to: "backup", label: "Replication link" }],
		},
		facts: [
			{
				slug: "nightly-sync",
				category: "runbook",
				title: "Nightly backup schedule",
				summary: "Runs at 02:00 UTC.",
				content: "Synthetic schedule description.",
				hostId: "backup",
				serviceId: "sync",
			},
		],
	});

	const review = reviewKnowledgeImport(baselineArchive, incoming);
	expect(review.network.changes).toEqual([]);
	expect(review.network.preservedFields).toEqual([
		"Owner",
		"Domain",
		"Subnet",
		"Gateway IP",
		"Gateway device",
		"Primary DNS",
		"DNS provider",
		"Wildcard ingress",
		"Port forwards",
	]);
	expect(review.additions.map((item) => `${item.kind}:${item.id}`)).toEqual([
		"host:backup",
		"service:sync",
		"link:nas->backup:network",
		"fact:nightly-sync",
	]);
	expect(review.updates).toEqual([]);
	expect(review.unchanged).toEqual([]);
	expect(review.preserved.map((item) => `${item.kind}:${item.id}`)).toEqual([
		"host:nas",
		"host:gateway",
		"service:media",
		"link:gateway->nas:uplink-core",
		"fact:mirror-first",
	]);
	expect(review.conflicts).toEqual([]);
	expect(review.duplicates).toEqual([]);
	expect(review.canImport).toBe(true);
	expect(review.requiresAcknowledgement).toBe(false);
	expect(canConfirmKnowledgeImport(review, false)).toBe(true);
});

it("detects matched-row updates, network field diffs, and preserved omitted fields", () => {
	const incoming = parseKnowledgeArchive({
		version: 1,
		inventory: {
			domain: "staging.example",
			network: {
				subnet: "192.0.2.0/24",
				gateway: {
					ip: "192.0.2.254",
					portForwards: [],
				},
			},
			hosts: [
				{
					id: "nas",
					name: "Archive NAS",
					role: "Storage",
					ip: "192.0.2.10",
					aliasIps: [],
					status: "degraded",
					volumes: [{ name: "Archive", raid: "RAID 5", state: "degraded" }],
					drives: [{ bay: "Bay 04", serial: "SYN04", status: "faulted" }],
				},
				{
					id: "gateway",
					name: "Gateway",
					role: "Router",
					ip: "192.0.2.1",
				},
			],
			services: [
				{
					id: "media",
					name: "Media Library",
					category: "Media",
					host: "nas",
					ip: "192.0.2.10",
					port: 8080,
					url: "https://media.lab.example",
				},
			],
			links: [
				{
					from: "gateway",
					to: "nas",
					label: "10GbE trunk",
					type: "uplink/core",
				},
			],
		},
		facts: [
			{
				slug: "mirror-first",
				category: "caveat",
				title: "Mirror before disk swap",
				summary: "Verify offsite copy first.",
				content:
					"Synthetic detailed runbook body that stays out of summary lists.",
			},
		],
	});

	const review = reviewKnowledgeImport(baselineArchive, incoming);
	expect(review.network.changes).toEqual([
		{
			field: "domain",
			label: "Domain",
			before: "lab.example",
			after: "staging.example",
		},
		{
			field: "gateway.ip",
			label: "Gateway IP",
			before: "192.0.2.1",
			after: "192.0.2.254",
		},
		{
			field: "gateway.portForwards",
			label: "Port forwards",
			before: "1 rule (443 → 192.0.2.10:443)",
			after: "None",
		},
	]);
	expect(review.network.unchangedFields).toEqual(["Subnet"]);
	expect(review.network.preservedFields).toContain("Primary DNS");

	// Matched nas updates only explicitly changed fields; omitted os/ssh/statusNote stay preserved.
	expect(review.updates).toEqual([
		expect.objectContaining({
			kind: "host",
			id: "nas",
			fields: ["aliasIps", "status", "volumes", "drives"],
		}),
		expect.objectContaining({
			kind: "link",
			id: "gateway->nas:uplink-core",
			fields: ["label"],
		}),
		expect.objectContaining({
			kind: "fact",
			id: "mirror-first",
			fields: ["summary"],
		}),
	]);
	// Matched gateway and media omitted optional fields and match on supplied fields.
	expect(review.unchanged.map((item) => `${item.kind}:${item.id}`)).toEqual([
		"host:gateway",
		"service:media",
	]);
	expect(review.canImport).toBe(true);
	expect(review.requiresAcknowledgement).toBe(true);
	expect(canConfirmKnowledgeImport(review, false)).toBe(false);
	expect(canConfirmKnowledgeImport(review, true)).toBe(true);
});

it("blocks duplicate keys, slug collisions, and missing references before any write", () => {
	const incoming = parseKnowledgeArchive({
		version: 1,
		inventory: {
			hosts: [
				{
					id: "nas",
					name: "Archive NAS",
					role: "Storage",
					ip: "192.0.2.10",
					volumes: [
						{ name: "archive", raid: "RAID 5" },
						{ name: "---", raid: "RAID 1" },
					],
					drives: [
						{ bay: "bay-04", status: "healthy" },
						{ bay: "Bay 05", status: "healthy" },
						{ bay: "bay-05", status: "healthy" },
					],
				},
				{
					id: "nas",
					name: "Duplicate NAS",
					role: "Storage",
					ip: "192.0.2.99",
				},
			],
			services: [
				{
					id: "orphan-svc",
					name: "Orphan Service",
					category: "Apps",
					host: "missing-host",
					ip: "192.0.2.50",
					port: 9000,
					url: "https://orphan.lab.example",
				},
				{
					id: "media",
					name: "Media Library",
					category: "Media",
					ip: "192.0.2.10",
					port: 8080,
					url: "https://media.lab.example",
				},
				{
					id: "media",
					name: "Media Duplicate",
					category: "Media",
					ip: "192.0.2.10",
					port: 8080,
					url: "https://media.lab.example",
				},
			],
			links: [
				{
					from: "gateway",
					to: "nas",
					label: "Renamed type collision",
					type: "uplink core",
				},
				{
					from: "gateway",
					to: "ghost",
					label: "Broken endpoint",
				},
			],
		},
		facts: [
			{
				slug: "broken-fact",
				category: "caveat",
				title: "Broken reference",
				summary: "Points to missing service.",
				content: "Synthetic body.",
				serviceId: "missing-service",
			},
			{
				slug: "mirror-first",
				category: "caveat",
				title: "Mirror before disk swap",
				summary: "Keep a verified copy before replacing a drive.",
				content:
					"Synthetic detailed runbook body that stays out of summary lists.",
			},
			{
				slug: "mirror-first",
				category: "caveat",
				title: "Duplicate slug",
				summary: "Second entry with same slug.",
				content: "Synthetic body.",
			},
		],
	});

	const review = reviewKnowledgeImport(baselineArchive, incoming);
	expect(review.canImport).toBe(false);
	expect(canConfirmKnowledgeImport(review, true)).toBe(false);
	expect(review.blockingDuplicateCount).toBe(4);
	expect(
		review.duplicates.filter((d) => d.blocking).map((d) => `${d.kind}:${d.id}`),
	).toEqual([
		"drive:nas:bay-05",
		"host:nas",
		"service:media",
		"fact:mirror-first",
	]);
	expect(review.conflicts.map((c) => `${c.kind}:${c.id}`)).toEqual([
		"volume:nas:archive",
		"volume:nas",
		"drive:nas:bay-04",
		"service:orphan-svc",
		"link:gateway->nas:uplink-core",
		"link:gateway->ghost:network",
		"fact:broken-fact",
	]);
});

it("warns on potential duplicate records under new IDs without blocking valid merges", () => {
	const incoming = parseKnowledgeArchive({
		version: 1,
		inventory: {
			hosts: [
				{
					id: "nas-copy",
					name: "Secondary NAS",
					role: "Storage",
					ip: "192.0.2.10",
				},
			],
			services: [
				{
					id: "media-dup",
					name: "Media Mirror",
					category: "Media",
					ip: "192.0.2.99",
					port: 8081,
					url: "https://media.lab.example/",
				},
				{
					id: "other-vhost",
					name: "Other Vhost",
					category: "Apps",
					ip: "192.0.2.10",
					port: 8080,
					domain: "other.lab.example",
					url: "https://other.lab.example",
				},
			],
		},
		facts: [
			{
				slug: "mirror-copy",
				category: "caveat",
				title: "mirror before disk swap",
				summary: "Different slug, matching title.",
				content: "Synthetic body.",
			},
		],
	});

	const review = reviewKnowledgeImport(baselineArchive, incoming);
	expect(review.conflicts).toEqual([]);
	expect(review.blockingDuplicateCount).toBe(0);
	expect(review.warningDuplicateCount).toBe(3);
	expect(review.duplicates.map((d) => `${d.kind}:${d.id}`)).toEqual([
		"host:nas-copy",
		"service:media-dup",
		"fact:mirror-copy",
	]);
	// Distinct virtual host domain on the same IP:port is not falsely flagged.
	expect(review.duplicates.some((d) => d.id === "other-vhost")).toBe(false);
	expect(review.canImport).toBe(true);
	expect(review.requiresAcknowledgement).toBe(true);
	expect(canConfirmKnowledgeImport(review, false)).toBe(false);
	expect(canConfirmKnowledgeImport(review, true)).toBe(true);
});

it("marks an identical re-import as no-change and never enables confirmation", () => {
	const review = reviewKnowledgeImport(baselineArchive, baselineArchive);
	expect(review.hasChanges).toBe(false);
	expect(review.canImport).toBe(false);
	expect(review.unchanged).toHaveLength(5);
	expect(canConfirmKnowledgeImport(review, true)).toBe(false);
});

it("screens size, JSON, secrets and depth locally before any transfer", async () => {
	const fetchSpy = vi.spyOn(globalThis, "fetch");

	const oversized = await stageKnowledgeImport(
		baselineArchive,
		"huge.json",
		"{}",
		MAX_IMPORT_BYTES + 1,
	);
	expect(oversized).toEqual({
		ok: false,
		error: "Choose a JSON export smaller than 4 MiB.",
	});

	const malformed = await stageKnowledgeImport(
		baselineArchive,
		"bad.json",
		"{",
	);
	expect(malformed.ok).toBe(false);
	if (!malformed.ok)
		expect(malformed.error).toContain("No changes were written");

	const withSecret = await stageKnowledgeImport(
		baselineArchive,
		"secret.json",
		JSON.stringify({
			version: 1,
			inventory: { token: "SYNTHETIC_SECRET_VALUE" },
			facts: [],
		}),
	);
	expect(withSecret.ok).toBe(false);
	if (!withSecret.ok) {
		expect(withSecret.error).not.toContain("SYNTHETIC_SECRET_VALUE");
		expect(withSecret.error).toContain("No changes were written");
	}

	for (const unsafe of [
		{ nested: ["Bearer syntheticCredential"] },
		{ nested: { "password=syntheticCredential": "x" } },
		JSON.parse(`${"[".repeat(34)}0${"]".repeat(34)}`),
	]) {
		const staged = await stageKnowledgeImport(
			baselineArchive,
			"unsafe.json",
			JSON.stringify(unsafe),
		);
		expect(staged.ok).toBe(false);
		expect(JSON.stringify(staged)).not.toContain("syntheticCredential");
	}
	// The file fits, but the preview envelope takes its UTF-8 bytes over the cap.
	const nearLimit = JSON.stringify("é".repeat(MAX_IMPORT_BYTES / 2 - 2));
	const wrapped = await stageKnowledgeImport(
		baselineArchive,
		"large.json",
		nearLimit,
	);
	expect(wrapped).toMatchObject({
		ok: false,
		error: expect.stringContaining("4 MiB"),
	});
	expect(fetchSpy).not.toHaveBeenCalled();
});

it("posts only a same-origin preview and reviews the server-normalized snapshot", async () => {
	const data = {
		version: 1,
		inventory: {
			hosts: [
				{
					id: "compute",
					name: "  Compute Node  ",
					role: "Docker",
					ip: "192.0.2.30",
				},
			],
		},
		facts: [],
	};
	const normalized = parseKnowledgeArchive(data);
	const fetchSpy = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(Response.json(normalized));
	const staged = await stageKnowledgeImport(
		baselineArchive,
		"addition.json",
		JSON.stringify(data),
	);
	expect(fetchSpy).toHaveBeenCalledTimes(1);
	expect(fetchSpy).toHaveBeenCalledWith("/api/kb", {
		method: "POST",
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action: "preview", data }),
	});
	expect(staged).toMatchObject({
		ok: true,
		fileName: "addition.json",
		archive: normalized,
		review: {
			additions: [{ kind: "host", id: "compute", label: "Compute Node" }],
		},
	});
});

it.each([
	[400, "invalid archive structure"],
	[403, "Administrator access"],
	[413, "4 MiB"],
	[500, "Could not verify"],
	[200, "Could not verify"],
] as const)("rejects unsafe or malformed hub preview responses (%s) without echoing private data", async (status, notice) => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({ error: "SYNTHETIC_PRIVATE_DETAIL" }, { status }),
	);
	const staged = await stageKnowledgeImport(
		baselineArchive,
		"input.json",
		"{}",
	);
	expect(staged).toMatchObject({
		ok: false,
		error: expect.stringContaining(notice),
	});
	expect(JSON.stringify(staged)).not.toContain("SYNTHETIC_PRIVATE_DETAIL");
});

it("routes an expired preview session to the existing unauthorized handler", async () => {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response(null, { status: 401 }),
	);
	await expect(
		stageKnowledgeImport(baselineArchive, "input.json", "{}"),
	).rejects.toMatchObject({ status: 401 });
});

it("bounds large preview groups while keeping exact counts and hiding raw fact bodies", () => {
	const manyHosts = Array.from({ length: 15 }, (_, index) => ({
		id: `node-${index + 1}`,
		name: `Synthetic Node ${index + 1}`,
		role: "Worker",
		ip: `198.51.100.${index + 1}`,
	}));
	const incoming = parseKnowledgeArchive({
		version: 1,
		inventory: { hosts: manyHosts },
		facts: [
			{
				slug: "mirror-first",
				category: "caveat",
				title: "Mirror before disk swap",
				summary: "Keep a verified copy before replacing a drive.",
				content: "SENSITIVE_LONG_RUNBOOK_BODY_MUST_NOT_APPEAR",
			},
		],
	});
	const review = reviewKnowledgeImport(baselineArchive, incoming);
	expect(boundSummary(review.additions)).toMatchObject({
		total: 15,
		omitted: 15 - MAX_PREVIEW_ITEMS,
	});
	expect(boundSummary(review.additions).items).toHaveLength(MAX_PREVIEW_ITEMS);

	const html = render(
		<KnowledgeImportReview
			fileName="bulk.json"
			review={review}
			acknowledged={false}
			busy={false}
			onAcknowledge={() => {}}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(html).toContain("15 records");
	expect(html).toContain(`+${15 - MAX_PREVIEW_ITEMS} more records`);
	expect(html).toContain("updates content");
	expect(html).not.toContain("SENSITIVE_LONG_RUNBOOK_BODY_MUST_NOT_APPEAR");
	expect(html).not.toContain("ssh admin@192.0.2.10");
});

it("renders accessible review states for blocked, protected, clean, and no-change imports", () => {
	const blockedReview = reviewKnowledgeImport(
		baselineArchive,
		parseKnowledgeArchive({
			version: 1,
			inventory: {
				services: [
					{
						id: "broken",
						name: "Broken",
						category: "Apps",
						host: "missing",
						ip: "192.0.2.99",
						port: 8080,
						url: "https://broken.lab.example",
					},
				],
			},
			facts: [],
		}),
	);
	const blockedHtml = render(
		<KnowledgeImportReview
			fileName="blocked.json"
			review={blockedReview}
			acknowledged={true}
			busy={false}
			onAcknowledge={() => {}}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(blockedHtml).toContain('role="alert"');
	expect(blockedHtml).toContain("Blocked · Not imported");
	expect(blockedHtml).not.toContain('id="kb-import-confirm"');
	expect(blockedHtml).toContain('id="kb-import-cancel"');

	const updateReview = reviewKnowledgeImport(
		baselineArchive,
		parseKnowledgeArchive({
			version: 1,
			inventory: {
				domain: "next.example",
				hosts: [
					{
						id: "nas",
						name: "Archive NAS",
						role: "Storage",
						ip: "192.0.2.10",
						status: "degraded",
					},
				],
			},
			facts: [],
		}),
	);
	const unackedHtml = render(
		<KnowledgeImportReview
			fileName="updates.json"
			review={updateReview}
			acknowledged={false}
			busy={false}
			onAcknowledge={() => {}}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(unackedHtml).toContain("Preview · Not imported");
	expect(unackedHtml).toContain("Nothing has been written.");
	expect(unackedHtml).toContain("lab.example → next.example");
	expect(unackedHtml).toContain('id="kb-import-ack"');
	expect(unackedHtml).toContain(
		"I reviewed the network field differences and matched record updates above",
	);
	expect(unackedHtml).toMatch(
		/disabled=""[^>]*id="kb-import-confirm"|id="kb-import-confirm"[^>]*disabled=""/,
	);
	expect(unackedHtml).toContain('id="kb-import-cancel"');

	const ackedHtml = render(
		<KnowledgeImportReview
			fileName="updates.json"
			review={updateReview}
			acknowledged={true}
			busy={false}
			onAcknowledge={() => {}}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(ackedHtml).toContain('id="kb-import-confirm"');
	expect(ackedHtml).not.toMatch(
		/disabled=""[^>]*id="kb-import-confirm"|id="kb-import-confirm"[^>]*disabled=""/,
	);

	const noChangeHtml = render(
		<KnowledgeImportReview
			fileName="same.json"
			review={reviewKnowledgeImport(baselineArchive, baselineArchive)}
			acknowledged={false}
			busy={false}
			onAcknowledge={() => {}}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(noChangeHtml).toContain("No changes · Not imported");
	expect(noChangeHtml).toContain("No differences detected.");
	expect(noChangeHtml).not.toContain('id="kb-import-confirm"');
	expect(noChangeHtml).toContain('id="kb-import-cancel"');

	const warningReview = reviewKnowledgeImport(
		baselineArchive,
		parseKnowledgeArchive({
			version: 1,
			inventory: {
				hosts: [
					{
						id: "nas-dup",
						name: "Backup NAS",
						role: "Storage",
						ip: "192.0.2.10",
					},
				],
			},
			facts: [],
		}),
	);
	const warningHtml = render(
		<KnowledgeImportReview
			fileName="dup-warning.json"
			review={warningReview}
			acknowledged={false}
			busy={false}
			onAcknowledge={() => {}}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	expect(warningHtml).toContain('id="kb-import-duplicates-heading"');
	expect(warningHtml).toContain("Possible duplicate records (1)");
	expect(warningHtml).toContain("Shares IP 192.0.2.10");
	expect(warningHtml).toContain(
		"I reviewed the possible duplicate warnings above",
	);
	expect(warningHtml).toMatch(
		/disabled=""[^>]*id="kb-import-confirm"|id="kb-import-confirm"[^>]*disabled=""/,
	);
	expect(warningHtml).toContain('id="kb-import-cancel"');
});

it("keeps import controls restricted to authenticated admins in the private workspace", () => {
	const common = {
		archive: baselineArchive,
		onArchive: () => {},
		onUnauthorized: () => {},
	};
	const adminHtml = render(
		<KnowledgeExplorer {...common} sample={false} canManage={true} />,
	);
	expect(adminHtml).toContain('aria-label="Choose knowledge archive JSON"');
	expect(adminHtml).toContain("Import");
	expect(adminHtml).toContain('aria-describedby="kb-import-help"');
	expect(adminHtml).toContain("Your hub checks the selected file");
	expect(adminHtml).not.toContain('id="kb-import-review"');

	for (const props of [
		{ sample: true, canManage: true },
		{ sample: false, canManage: false },
	]) {
		const html = render(<KnowledgeExplorer {...common} {...props} />);
		expect(html).not.toContain('aria-label="Choose knowledge archive JSON"');
		expect(html).not.toContain('id="kb-import-review"');
	}
});

it("re-checks the previewed archive right before writing and refuses bodies over the server limit", () => {
	const incoming = parseKnowledgeArchive({
		version: 1,
		inventory: {},
		facts: [],
	});
	const revision = "a".repeat(64);
	const same = prepareConfirmedImport(
		baselineArchive,
		parseKnowledgeArchive(JSON.parse(JSON.stringify(baselineArchive))),
		incoming,
		revision,
	);
	for (const invalid of [null, "", "a".repeat(63), "z".repeat(64)]) {
		expect(
			prepareConfirmedImport(
				baselineArchive,
				baselineArchive,
				incoming,
				invalid,
			),
		).toEqual({ kind: "unverified" });
	}
	expect(same.kind).toBe("send");
	if (same.kind === "send")
		expect(JSON.parse(same.body)).toEqual({
			action: "import",
			data: incoming,
			expected: revision,
		});
	const changed = parseKnowledgeArchive({
		...baselineArchive,
		facts: [
			...baselineArchive.facts,
			{
				slug: "new-note",
				category: "caveat",
				title: "New note",
				summary: "Added elsewhere.",
				content: "Added by another admin.",
			},
		],
	});
	expect(
		prepareConfirmedImport(baselineArchive, changed, incoming, revision),
	).toEqual({ kind: "changed" });
	// The JSON text fits under 4 MiB, but the request wrapper and multi-byte text push it over.
	const big = parseKnowledgeArchive({
		version: 1,
		inventory: {},
		facts: Array.from({ length: 80 }, (_, index) => ({
			slug: `note-${index}`,
			category: "caveat",
			title: `Note ${index}`,
			summary: "Large synthetic note.",
			content: "é".repeat(30_000),
		})),
	});
	expect(
		prepareConfirmedImport(baselineArchive, baselineArchive, big, revision)
			.kind,
	).toBe("too-large");
	expect(createImportRequestBody(incoming, revision)).toEqual({
		action: "import",
		data: incoming,
		expected: revision,
	});
	expect(MAX_IMPORT_BYTES).toBe(4 * 1024 * 1024);
});

it("bounds the initial inventory across categories and searches unmounted notes", () => {
	const archive: KnowledgeArchive = {
		...baselineArchive,
		facts: Array.from({ length: 6800 }, (_, index) => ({
			slug: `entry-${index}`,
			category: "runbook" as const,
			title: `Runbook ${index}`,
			summary: "Routine maintenance",
			content: index === 6799 ? "Verify the offsite copy" : "Check storage",
			tags: index === 6799 ? ["assistant-unconfirmed", "nightly"] : [],
		})),
	};
	const html = renderToStaticMarkup(
		<Inventory archive={archive} onNote={vi.fn()} />,
	);
	expect(html.match(/<summary /g)).toHaveLength(100);
	expect(html).toContain("Showing 100 of 6,803");
	expect(html).toContain('aria-label="Search inventory"');
	expect(html).toContain('aria-live="polite"');
	expect(html).toContain("Show more");
	expect(html).not.toContain("Runbook 6799");

	const search = inventorySearch(archive);
	expect(search("maintenance")).toMatchObject({ shown: 100, total: 6800 });
	const next = search("", 200);
	expect(next.shown).toBe(200);
	expect(next.groups[2].items[97].id).toBe("entry-97");
	expect(search("", 6900).groups[2].items.at(-1)?.id).toBe("entry-6799");
	for (const query of [
		" OFFSITE COPY ",
		"nightly",
		"entry-6799",
		"Runbook 6799",
	]) {
		const result = search(query);
		expect(result).toMatchObject({ total: 1, shown: 1 });
		expect(result.groups[2].items[0].note).toBe("entry-6799");
	}
	expect(search("assistant-unconfirmed").total).toBe(0);
	expect(search("not present").total).toBe(0);
	expect(search("")).toMatchObject({ total: 6803, shown: 100 });
});

it("keeps group totals visible when earlier matches take the whole page", () => {
	const archive: KnowledgeArchive = {
		version: 1,
		inventory: {
			hosts: Array.from({ length: 100 }, (_, index) => ({
				id: `host-${index}`,
				name: `Host ${index}`,
				role: "Storage",
				ip: "192.0.2.1",
			})),
			services: Array.from({ length: 5 }, (_, index) => ({
				id: `app-${index}`,
				name: `App ${index}`,
				category: "Storage",
				ip: "192.0.2.1",
				port: 443,
				url: "https://files.example.org",
			})),
		},
		facts: Array.from({ length: 1001 }, (_, index) => ({
			...baselineArchive.facts[0],
			slug: `fact-${index}`,
		})),
	};
	const html = renderToStaticMarkup(<Inventory archive={archive} />);
	expect(html.match(/<summary /g)).toHaveLength(100);
	expect(html).toContain("Showing 100 of 1,106");
	expect(html).toContain("Services");
	expect(html).toContain("5 not shown yet");
	expect(html).toContain("Facts and runbooks");
	expect(html).toContain("1,001 not shown yet");
	expect(html).not.toContain("App 0");
	expect(html).not.toContain("No records yet");
});

it("searches nested hardware and probe text and finite numbers without matching JSON keys or flags", () => {
	const search = inventorySearch({
		version: 1,
		inventory: {
			hosts: [
				{
					id: "box",
					name: "Box",
					ip: "192.0.2.5",
					role: "NAS",
					hardware: {
						rackCode: ["North shelf", null, { healthy: true }],
						memoryMiB: 8192,
						cpu: { cores: 64, unknown: [Number.NaN, Number.POSITIVE_INFINITY] },
					},
					probe: {
						port: 49161,
						indicator: { label: "Drive bay", failed: false },
					},
				},
			],
			services: [
				{
					id: "app",
					name: "App",
					category: "Storage",
					ip: "192.0.2.5",
					port: 443,
					url: "https://files.example.org",
					probe: { port: 55777, response: ["Ping ok", null, true] },
				},
			],
		},
		facts: [],
	});
	for (const value of [
		"north shelf",
		"Drive bay",
		"ping ok",
		"8192",
		"64",
		"49161",
		"55777",
	])
		expect(search(value).total).toBe(1);
	for (const key of [
		"rackCode",
		"memoryMiB",
		"cores",
		"port",
		"NaN",
		"Infinity",
		"healthy",
		"indicator",
		"response",
		"null",
		"true",
		"false",
	])
		expect(search(key).total).toBe(0);
});

it("keeps focus on the original summary after Confirm or a failed Delete", () => {
	const summary = { focus: vi.fn(), isConnected: true };
	const next = { focus: vi.fn(), isConnected: true };
	const search = { current: { focus: vi.fn(), isConnected: true } };
	noteReturnFocus([summary, next], 0, search)();
	expect(summary.focus).toHaveBeenCalledOnce();
	expect(next.focus).not.toHaveBeenCalled();
	expect(search.current.focus).not.toHaveBeenCalled();
});

it("returns from Undo or Dismiss to the next summary, the previous one or search", () => {
	const control = () => ({ focus: vi.fn(), isConnected: true });
	const before = control(),
		deleted = control(),
		after = control();
	const search = { current: control() };
	const restore = noteReturnFocus([before, deleted, after], 1, search);
	deleted.isConnected = false;
	restore();
	expect(after.focus).toHaveBeenCalledOnce();
	expect(before.focus).not.toHaveBeenCalled();
	after.isConnected = false;
	restore();
	expect(before.focus).toHaveBeenCalledOnce();
	expect(search.current.focus).not.toHaveBeenCalled();
	noteReturnFocus([deleted], 0, search)();
	expect(search.current.focus).toHaveBeenCalledOnce();
	expect(deleted.focus).not.toHaveBeenCalled();
});

it("keeps the small inventory complete and indexes links at both endpoints", () => {
	const html = renderToStaticMarkup(<Inventory archive={baselineArchive} />);
	expect(html).not.toContain("Show more");
	expect(html).toContain("Archive NAS");
	expect(html).toContain("Media Library");
	expect(html).toContain("Mirror before disk swap");
	const search = inventorySearch(baselineArchive);
	expect(search("core trunk").groups[0].items.map((item) => item.id)).toEqual([
		"nas",
		"gateway",
	]);
	for (const term of [
		"SYN04",
		"RAID 5",
		"admin@192.0.2.10",
		"media.lab.example",
		"Synthetic media catalog",
	]) {
		expect(search(term).total).toBe(1);
	}
});

it("labels the assistant's unconfirmed notes and offers the owner Confirm and Delete", () => {
	const archive = {
		version: 1 as const,
		inventory: {},
		facts: ["mine", "theirs"].map((slug) => ({
			slug,
			title: slug,
			category: "caveat" as const,
			summary: "S",
			content: "C",
			...(slug === "theirs" && { tags: ["assistant-unconfirmed"] }),
		})),
	};
	const owner = renderToStaticMarkup(
		<Inventory archive={archive} onNote={() => undefined} />,
	);
	expect(owner.match(/Written by the assistant, not confirmed/g)).toHaveLength(
		1,
	);
	expect(owner).toContain('aria-label="Confirm theirs"');
	expect(owner).toContain('aria-label="Delete theirs"');
	expect(owner).not.toContain("Confirm mine");
	expect(owner).not.toContain("assistant-unconfirmed");
	expect(renderToStaticMarkup(<Inventory archive={archive} />)).not.toContain(
		"Confirm theirs",
	);
});
