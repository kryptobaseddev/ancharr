import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { type KnowledgeArchive, parseKnowledgeArchive } from "#/lib/kb/archive";
import { KnowledgeExplorer, KnowledgeImportReview } from "./knowledge-explorer";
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

it("validates staged files without writing and hides rejected secrets or invalid inputs", () => {
	const fetchSpy = vi.spyOn(globalThis, "fetch");

	const oversized = stageKnowledgeImport(
		baselineArchive,
		"huge.json",
		"{}",
		MAX_IMPORT_BYTES + 1,
	);
	expect(oversized).toEqual({
		ok: false,
		error: "Choose a JSON export smaller than 4 MiB.",
	});

	const malformed = stageKnowledgeImport(baselineArchive, "bad.json", "{");
	expect(malformed.ok).toBe(false);
	if (!malformed.ok)
		expect(malformed.error).toContain("No changes were written");

	const withSecret = stageKnowledgeImport(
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

	const valid = stageKnowledgeImport(
		baselineArchive,
		"addition.json",
		JSON.stringify({
			version: 1,
			inventory: {
				hosts: [
					{
						id: "compute",
						name: "Compute Node",
						role: "Docker",
						ip: "192.0.2.30",
					},
				],
			},
			facts: [],
		}),
	);
	expect(valid.ok).toBe(true);
	if (valid.ok) {
		expect(valid.review.additions).toHaveLength(1);
		expect(createImportRequestBody(valid.archive)).toEqual({
			action: "import",
			data: valid.archive,
		});
	}
	expect(fetchSpy).not.toHaveBeenCalled();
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
		prepareConfirmedImport(baselineArchive, baselineArchive, big).kind,
	).toBe("too-large");
	expect(createImportRequestBody(incoming)).toEqual({
		action: "import",
		data: incoming,
	});
	expect(MAX_IMPORT_BYTES).toBe(4 * 1024 * 1024);
});
