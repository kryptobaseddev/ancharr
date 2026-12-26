import { fingerprintById } from "#/lib/discovery/fingerprints";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { readKnowledgeSnapshotFromDb } from "#/lib/kb/engine.server";
import { isBehindProxy } from "#/lib/kb/named-service";
import { isToldServer, isUnconfirmed } from "#/lib/kb/unconfirmed";
import type { Drift } from "./drift";
import { isSilent, type PortSighting, type Sighting } from "./sightings";
import { clock, readSightings } from "./store.server";

/** Whose records are whose, and what Ancharr calls them. */

/** References of records that only Ancharr wrote. Everything else is the owner's. */
export function ownedRecords(): Set<string> {
	const snap = readKnowledgeSnapshotFromDb();
	const of = <T extends object>(rows: readonly T[], ref: (row: T) => string) =>
		rows.flatMap((row) =>
			"provenance" in row && row.provenance ? [ref(row)] : [],
		);
	return new Set([
		...of(
			snap.hosts.filter((host) => !isToldServer(host)),
			({ id }) => `host:${id}`,
		),
		...of(snap.services, ({ id }) => `service:${id}`),
		...of(snap.facts, ({ slug }) => `fact:${slug}`),
		...of(
			snap.links,
			({ fromHostId, toHostId, linkType }) =>
				`link:${fromHostId}->${toHostId}:${linkType}`,
		),
	]);
}

const products: Record<string, string> = {
	synology: "Synology NAS",
	ugreen: "UGREEN NAS",
	truenas: "TrueNAS",
	unraid: "Unraid server",
};

/** An address like any other, as long as it is one and not a text. */
const hostname = /^(?=.{1,80}$)[a-z0-9-]{1,40}(?:\.[a-z0-9-]{1,40})+$/i;

/** Our own label for a service, only once a rule that fits nothing else has proven it. */
function provenLabel(port: PortSighting | undefined): string | null {
	const { service, proven, nextService } = port ?? {};
	return service && proven && !nextService
		? (fingerprintById(service)?.label ?? null)
		: null;
}

/** Behind a proxy only the name tells services apart. What proves to run at the port is the proxy. */
function plainService(
	service: ReturnType<typeof readKnowledgeSnapshotFromDb>["services"][number],
	sightings: ReadonlyMap<string, Sighting>,
): string {
	if (!isBehindProxy(service))
		return (
			provenLabel(sightings.get(service.ip)?.ports[service.port]) ??
			"the service"
		);
	return service.domain && hostname.test(service.domain)
		? service.domain
		: "a service known by its name";
}

/** What proves to run there now. A port that fell silent says nothing about the device any more. */
function plainDevice(ip: string, row: Sighting | undefined): string {
	const now = clock.now();
	const ports = Object.values(row?.ports ?? {}).filter(
		(port) => !isSilent(port, now),
	);
	const product = ports.find(
		(port) => provenLabel(port) && products[port.service ?? ""],
	);
	if (product) return `the ${products[product.service ?? ""]} at ${ip}`;
	const runs = [
		...new Set(ports.flatMap((port) => provenLabel(port) ?? [])),
	].sort();
	return `the device ${runs.length ? `with ${runs.slice(0, 2).join(" and ")} ` : ""}at ${ip}`;
}

/**
 * What Ancharr calls each record no person confirmed: by its address and what proved to run there,
 * in our own words, never by the name somebody wrote or a device gave itself. Titles, summaries
 * and the model's prompt use only this.
 */
export function plainNames(
	/**
	 * Devices whose recorded address may be somebody else's by now: where they proved to be, or null
	 * when nothing proves it. Then no label is used.
	 */
	moved: ReadonlyMap<string, string | null> = new Map(),
): Map<string, string> {
	const { hosts, services, facts } = readKnowledgeSnapshotFromDb();
	const sightings = readSightings();
	return new Map([
		...hosts
			.filter(isUnconfirmed)
			.map(
				({ id, ip }) =>
					[
						`host:${id}`,
						plainDevice(
							ip,
							moved.get(id) === null
								? undefined
								: sightings.get(moved.get(id) ?? ip),
						),
					] as const,
			),
		...services
			.filter(isUnconfirmed)
			.map(
				(service) =>
					[
						`service:${service.id}`,
						`${plainService(service, sightings)} at ${service.ip}:${service.port}`,
					] as const,
			),
		...facts
			.filter(isUnconfirmed)
			.map(({ slug }) => [`fact:${slug}`, `the note ${slug}`] as const),
	]);
}

/** The records with those names, for whatever Ancharr says about them. */
export function spoken(
	{ inventory, ...archive }: KnowledgeArchive,
	moved?: ReadonlyMap<string, string | null>,
): KnowledgeArchive {
	const plain = plainNames(moved);
	return {
		...archive,
		inventory: {
			...inventory,
			hosts: inventory.hosts?.map((host) => ({
				...host,
				name: plain.get(`host:${host.id}`) ?? host.name,
			})),
			services: inventory.services?.map((service) => ({
				...service,
				name: plain.get(`service:${service.id}`) ?? service.name,
			})),
		},
	};
}

/** Which devices these differences say are somewhere else, for plainNames. */
export function whereMoved(
	drift: readonly Drift[],
): Map<string, string | null> {
	return new Map(
		drift.flatMap((d) => {
			if (d.kind === "unclear") return [[d.hostId, null] as const];
			if (d.kind === "silent")
				return d.maybeMoved === "sure" ? [[d.hostId, d.to] as const] : [];
			if (d.kind !== "moved") return [];
			// Unproven, but nobody else is at the old address: what ran there was this device.
			return d.sure || d.taken
				? [[d.hostId, d.sure ? d.to : null] as const]
				: [];
		}),
	);
}
