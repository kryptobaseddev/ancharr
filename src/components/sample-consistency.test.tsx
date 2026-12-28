import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { sampleProviders } from "#/lib/routines/sample";
import { overviewSubtitle } from "./hub";
import { type HubHost, sampleArchive } from "./hub-data";
import { Queue } from "./hub-media";
import { readingCapacity, ServiceTile, StoragePanel } from "./hub-panels";
import { sampleRoutines } from "./routines";

// The briefing of the sample dashboard must describe the hub that the other sample views show.
const now = new Date("2026-12-27T16:00:00.000Z");
const nothing = () => undefined;
const network = vi.fn();
beforeEach(() => {
	network.mockClear();
	vi.stubGlobal("fetch", network);
});
afterEach(() => {
	expect(network).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
});

const services = sampleArchive.inventory.services ?? [];
const nas = sampleArchive.inventory.hosts?.find(
	({ id }) => id === "nas",
) as HubHost;
const findings = (routine: string, archive = sampleArchive) =>
	sampleRoutines(archive, now).briefing.findings.filter(
		(finding) => finding.routine === routine,
	);
const items = (kind: string, archive = sampleArchive) =>
	sampleProviders(archive, now)
		.flatMap(({ reading }) => reading?.items ?? [])
		.filter((item) => item.kind === kind);
const storageCard = (host: HubHost) =>
	renderToStaticMarkup(
		<StoragePanel host={host} sample inspect={nothing} select={nothing} />,
	);
const withNas = (change: Partial<HubHost>): KnowledgeArchive => ({
	...sampleArchive,
	inventory: {
		...sampleArchive.inventory,
		hosts: sampleArchive.inventory.hosts?.map((host) =>
			host.id === "nas" ? { ...host, ...change } : host,
		),
	},
});

it("reports every service that the sample calls Online as running, Bazarr too", () => {
	const reported = new Map(
		items("container").map(({ name, status }) => [name, status]),
	);
	expect(reported.get("bazarr")).toBe("running");
	for (const service of services) {
		expect(
			renderToStaticMarkup(
				<ServiceTile service={service} sample select={nothing} />,
			),
		).toContain("Online");
		expect(reported.get(service.container ?? ""), service.name).toBe("running");
	}
	expect(findings("connection-health")).toEqual([]);
});

it("reports the containers that the header counts, with none missing or extra", () => {
	const recorded = services.flatMap(({ container }) => container ?? []);
	const reported = items("container").map(({ name }) => name);
	expect(reported).toEqual(recorded);
	expect(
		overviewSubtitle({
			sample: true,
			hosts: 0,
			services: 0,
			facts: 0,
			containers: reported.length,
		}),
	).toContain("12 containers");
	expect(findings("inventory-drift")).toEqual([]);
});

it("keeps a service added in the sample in step with Docker", () => {
	const archive: KnowledgeArchive = {
		...sampleArchive,
		inventory: {
			...sampleArchive.inventory,
			services: [
				...services,
				{ ...services[0], id: "example", container: "example" },
			],
		},
	};
	expect(items("container", archive)).toHaveLength(services.length + 1);
	expect(findings("inventory-drift", archive)).toEqual([]);
});

it("gives the Media pool the use, size and health of the storage card", () => {
	const card = storageCard(nas);
	const pools = items("drive");
	expect(pools).toHaveLength(1);
	const [pool] = pools;
	const capacity = readingCapacity(pool);
	expect(pool).toMatchObject({ name: "Media pool", status: "healthy" });
	const { usedBytes = 0, totalBytes = 1 } = capacity ?? {};
	expect(
		Math.abs((usedBytes / totalBytes) * 100 - (pool.progress ?? 0)),
	).toBeLessThan(1);
	expect(card).toContain("Healthy");
	expect(card).toContain(`${pool.progress}%`);
	expect(card).toContain(capacity?.text);
	expect(capacity?.text).toContain(`of ${nas.volumes?.[0].capacity}`);
	expect(findings("storage-capacity")).toEqual([]);
	expect(sampleRoutines(sampleArchive, now).briefing.storage).toEqual([]);
});

it("tells of a degraded pool in the briefing and on the storage card alike", () => {
	const volumes = nas.volumes?.map((volume) => ({
		...volume,
		state: "degraded",
	}));
	const archive = withNas({ volumes });
	expect(findings("connection-health", archive)).toMatchObject([
		{ title: "Media pool is degraded" },
	]);
	expect(storageCard({ ...nas, volumes })).toContain("Check storage");
});

it("asks for approval only on containers that the sample shows", () => {
	const shown = services.flatMap(({ container }) => container ?? []);
	const approvals = findings("pending-approvals");
	expect(approvals.length).toBeGreaterThan(0);
	for (const { subject } of approvals) expect(shown).toContain(subject.name);
});

it("reports only the transfers in the visible queue, with their progress", () => {
	const queue = renderToStaticMarkup(
		<Queue paused={[]} toggle={nothing} approved={false} inspect={nothing} />,
	);
	const transfers = items("transfer");
	expect(queue).toContain(`${transfers.length} items`);
	for (const { name, progress } of transfers) {
		expect(queue).toContain(name);
		expect(queue).toContain(`${progress}%`);
	}
	expect(findings("stalled-downloads")).toEqual([]);
});
