import { driverLabels, drivers } from "#/lib/adapters/providers";
import type { MacAt } from "#/lib/discovery/identity";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isBehindProxy } from "#/lib/kb/named-service";
import {
	isSettled,
	isSilent,
	isUsuallyOn,
	type PortSighting,
	type Sighting,
	shownSince,
} from "./sightings";
import { type RemovedDevice, thresholds, type WatchMode } from "./types";

/** What was seen against what AKB records. Pure: it reads both and changes neither. */

type Host = NonNullable<KnowledgeArchive["inventory"]["hosts"]>[number];
type Service = NonNullable<KnowledgeArchive["inventory"]["services"]>[number];

export type Drift = { key: string } & (
	| { kind: "new-device"; ip: string }
	| { kind: "new-service"; ip: string; port: number; hostId: string }
	| {
			kind: "moved";
			hostId: string;
			from: string;
			to: string;
			proof: string;
			by: "key" | "mac" | "name";
			/** The certificate key or MAC address and a service prove it. A name and a page can be copied. */
			sure: boolean;
			/** Another device answers at the old address now, as DHCP does it. */
			taken: boolean;
			usuallyOn: boolean;
	  }
	/** The old address answers as something else, and only a name says where the device went. */
	| { kind: "unclear"; hostId: string; ip: string; to: string }
	| {
			kind: "changed-service";
			ip: string;
			port: number;
			serviceId: string;
			next: NonNullable<PortSighting["nextService"]>["value"];
			since: string;
	  }
	| {
			kind: "changed-key";
			ip: string;
			port: number;
			serviceId: string | null;
			since: string;
	  }
	| {
			kind: "silent";
			hostId: string;
			ip: string;
			since: string;
			usuallyOn: boolean;
			/** What is, or may be, the same device showed up elsewhere. It has not been there for long enough. */
			maybeMoved: "sure" | "unsure" | null;
			/** Where that is. */
			to: string | null;
	  }
	| {
			kind: "service-down";
			serviceId: string;
			/** Others on the same port: the names behind a proxy that fell silent. */
			also: string[];
			hostId: string | null;
			ip: string;
			port: number;
			since: string;
			usuallyOn: boolean;
			/** Nothing it ran answers any more, so another device may have its address now. */
			allGone: boolean;
	  }
	/** Its proxy answers, but only to say that the app behind the name does not. */
	| {
			kind: "app-down";
			serviceId: string;
			name: string;
			ip: string;
			port: number;
			since: string;
			usuallyOn: boolean;
	  }
	| { kind: "absent"; hostId: string; since: string }
	| { kind: "returned"; hostId: string; ip: string }
);

export interface DriftInput {
	archive: KnowledgeArchive;
	sightings: ReadonlyMap<string, Sighting>;
	/** What apps behind a proxy last answered at their names, by service. */
	apps?: Readonly<
		Record<string, { misses: number; missedSince: string | null }>
	>;
	/** Whether the owner lets Ancharr contact an address now. No other is compared. */
	allows: (ip: string) => boolean;
	/** Differences the owner chose to leave as they are. */
	declined: (key: string) => boolean;
	/** The owner's own choice for each device, when they made one. */
	watch: ReadonlyMap<string, WatchMode>;
	/** Hosts a saved connection uses. */
	connected: ReadonlySet<string>;
	/** Devices the owner removed. They are not new again. */
	removed: readonly RemovedDevice[];
	/** Left out when no connected server knows devices. */
	macs?: Macs;
	now: Date;
}

export interface Macs {
	/** The MAC address each recorded device had at its recorded address. Never a made-up one. */
	recorded: ReadonlyMap<string, string>;
	/** Which MAC address is where now, by address. */
	now: ReadonlyMap<string, MacAt>;
}

export const addressesOf = (host: Host): string[] => [
	host.ip,
	...(host.aliasIps ?? []),
];

/** Products that pass requests on to services known by a name. */
const proxies = new Set(["caddy", "npm", "traefik"]);

/** Recorded as switched off or not built yet: silence is expected. */
const expectedOff = (host: Host) =>
	host.status === "offline" || host.status === "planned";

const words = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

export function serviceLabel(
	port: Pick<PortSighting, "driver" | "name">,
): string {
	return port.driver && drivers.includes(port.driver)
		? driverLabels[port.driver]
		: port.name;
}

/** A reverse DNS name that names the device, not one a router derives from its address. */
function ownNames({ ip, names }: Sighting): string[] {
	const last = ip.split(".").slice(-1)[0];
	return names.filter(
		(name) => !name.split(/[^0-9]+/).includes(last) && !name.includes(ip),
	);
}

const portable =
	/\b(?:i?phone|mobile|ipad|tablet|android|pixel|galaxy|laptop|notebook|\w*book|watch|tv|television|console|playstation|xbox)\b/i;

/**
 * Whether a device should always answer, so its silence is worth a word. The owner's choice comes
 * first. Without one, it must run something Ancharr records or uses, answer nearly every look, and
 * not be a phone, a laptop or a television.
 */
export function isWatched(
	host: Host,
	row: Sighting | undefined,
	{
		archive,
		watch,
		connected,
	}: Pick<DriftInput, "archive" | "watch" | "connected">,
): boolean {
	const mode = watch.get(host.id) ?? "auto";
	if (mode !== "auto") return mode === "yes";
	return (
		row !== undefined &&
		!portable.test(`${host.name} ${host.role} ${host.os ?? ""}`) &&
		(connected.has(host.id) ||
			(archive.inventory.services ?? []).some((s) => s.host === host.id)) &&
		isUsuallyOn(row)
	);
}

/** Certificate keys that belong to one device only. */
const ownKeysOf = (row: Sighting) =>
	Object.values(row.ports).flatMap(({ tlsKey, shared }) =>
		tlsKey && !shared ? [tlsKey] : [],
	);

const keysOf = (row: Sighting) =>
	Object.values(row.ports).flatMap(({ tlsKey }) => (tlsKey ? [tlsKey] : []));

/** What identifies a device: its own keys and the services that proved themselves there. */
export function traitsOf(
	row: Sighting,
	now: Date,
): Pick<RemovedDevice, "keys" | "services"> {
	// A port that is gone or shows something else says what was there before, not what is there.
	const ports = Object.values(row.ports).filter((port) => !isSilent(port, now));
	return {
		keys: [
			...new Set(
				ports.flatMap(({ tlsKey, shared, nextKey }) =>
					tlsKey && !shared && !nextKey ? [tlsKey] : [],
				),
			),
		],
		services: [
			...new Set(
				ports.flatMap(({ service, proven, nextService }) =>
					service && proven && !nextService ? [service] : [],
				),
			),
		].sort(),
	};
}

/** Whether what answers here is a device the owner removed. In doubt it is not, and is told. */
export function isRemoved(row: Sighting, gone: RemovedDevice, now: Date) {
	const { keys, services } = traitsOf(row, now);
	if (gone.keys.length) return keys.some((key) => gone.keys.includes(key));
	return (
		row.ip === gone.ip &&
		// It had no key of its own and none of these ports, so this is another device.
		!keys.length &&
		Object.entries(row.ports).every(
			([port, seen]) =>
				isSilent(seen, now) || gone.ports.includes(Number(port)),
		) &&
		JSON.stringify(services) === JSON.stringify(gone.services)
	);
}

/** When the old address last showed a key, or null while it still does. */
function lastShown(row: Sighting, key: string): string | null {
	let last = "";
	for (const port of Object.values(row.ports)) {
		const waits = port.nextKey?.value === key;
		if (port.tlsKey !== key && !waits) continue;
		if (row.misses === 0 && port.misses === 0 && (waits || !port.nextKey))
			return null;
		last = [
			last,
			waits ? port.lastSeen : (port.keySeen ?? port.firstSeen),
		].sort()[1];
	}
	return last;
}

/** Whether a MAC address also answers at other addresses, as behind a repeater. It names no device then. */
export const isSharedMac = (
	{ addresses }: MacAt,
	own: readonly string[],
	all: ReadonlyMap<string, Sighting>,
): boolean =>
	addresses.some((ip) => !own.includes(ip) && all.get(ip)?.misses === 0);

/** Whether the MAC address the device had is at the new address now, and no longer at the old one. */
function hasMovedMac(
	before: Sighting,
	after: Sighting,
	all: ReadonlyMap<string, Sighting>,
	recorded: string,
	now: Macs["now"],
): boolean {
	const there = now.get(after.ip);
	const here = now.get(before.ip);
	return (
		there?.mac === recorded &&
		// Heard since something answers there, so it is not about whoever had the address before.
		there.at !== null &&
		(there.at >= after.upSince ||
			// A lease dates from before the device answers. One given after it left is as good.
			(there.leased === true && there.at >= before.lastSeen)) &&
		(before.misses > 0 || (here !== undefined && here.mac !== recorded)) &&
		!isSharedMac(there, [before.ip, after.ip], all)
	);
}

/**
 * Whether one device after the other showed a key, these two last. A key that two addresses ever
 * showed at the same time is on several devices, and identifies none of them.
 */
function isHandedOn(
	key: string,
	before: Sighting,
	after: Sighting,
	all: ReadonlyMap<string, Sighting>,
): boolean {
	// An address where the key still waits to be believed has it as well.
	const holders = [...all.values()]
		.flatMap((row) => {
			const from = shownSince(row, key);
			return from ? [{ row, from }] : [];
		})
		.sort((a, b) => (a.from < b.from ? -1 : 1));
	return (
		holders.at(-1)?.row === after &&
		holders.at(-2)?.row === before &&
		keysOf(after).includes(key) &&
		!holders.some(({ row }) =>
			Object.values(row.ports).some((p) => p.tlsKey === key && p.copied),
		) &&
		holders.slice(0, -1).every(({ row }, i) => {
			const left = lastShown(row, key);
			return left !== null && left < holders[i + 1].from;
		})
	);
}

interface Identity {
	proof: string;
	by: "key" | "mac" | "name";
	sure: boolean;
}

function identityOf(
	before: Sighting,
	after: Sighting,
	all: ReadonlyMap<string, Sighting>,
	mac: string | undefined,
	macsNow: Macs["now"] | undefined,
): Identity | null {
	for (const key of ownKeysOf(before)) {
		if (isHandedOn(key, before, after, all))
			// A restored backup has the key as well, so it takes a service to be sure.
			return provesSameService(before, after)
				? {
						proof: "the same certificate key and the same service",
						by: "key",
						sure: true,
					}
				: { proof: "the same certificate key", by: "key", sure: false };
	}
	if (mac && macsNow && hasMovedMac(before, after, all, mac, macsNow))
		return {
			proof: "the same MAC address",
			by: "mac",
			// A copy can have the MAC address as well, so it takes a service, and no key that is missing.
			// A lease says who the address is kept for, not who answers there.
			sure:
				!macsNow.get(after.ip)?.leased &&
				!ownKeysOf(before).length &&
				provesSameService(before, after),
		};
	// It had a key and the other device does not show it. A copied name proves nothing then.
	const keys = keysOf(before);
	if (
		ownKeysOf(before).length ||
		(keys.length && !keysOf(after).some((key) => keys.includes(key)))
	)
		return null;
	// Without a key, it must have appeared after the device, or all it ran, left the old address.
	const ran = Object.values(before.ports).filter(({ service }) => service);
	// A device can return to an address it had before.
	const came = after.back ?? after.firstSeen;
	const appeared = before.misses
		? came > before.lastSeen
		: ran.length > 0 &&
			ran.every((port) =>
				port.nextService
					? came >= port.nextService.since
					: port.misses > 0 && came > port.lastSeen,
			);
	if (!appeared) return null;
	const name = ownNames(before).find((n) => ownNames(after).includes(n));
	const service = Object.entries(before.ports).some(
		([port, { service }]) => service && after.ports[port]?.service === service,
	);
	return name && service
		? { proof: "the same name and the same service", by: "name", sure: false }
		: null;
}

const provesSameService = (before: Sighting, after: Sighting) =>
	Object.values(after.ports).some(
		({ service, proven, misses }) =>
			service &&
			proven &&
			misses === 0 &&
			Object.values(before.ports).some((port) => port.service === service),
	);

/** Where a device may have gone: one new address that proves to be the same device. */
export function movedTo(
	before: Sighting,
	unrecorded: readonly Sighting[],
	all: ReadonlyMap<string, Sighting>,
	hostId?: string,
	macs?: Macs,
): ({ row: Sighting } & Identity) | null {
	const mac = hostId ? macs?.recorded.get(hostId) : undefined;
	const found = unrecorded.flatMap((row) => {
		const identity =
			row.misses === 0 ? identityOf(before, row, all, mac, macs?.now) : null;
		return identity ? [{ row, ...identity }] : [];
	});
	return found.length === 1 ? found[0] : null;
}

export function compare(input: DriftInput): Drift[] {
	const { archive, sightings, now } = input;
	const hosts = archive.inventory.hosts ?? [];
	const services = archive.inventory.services ?? [];
	const rows = [...sightings.values()].filter((row) => input.allows(row.ip));
	const hostAt = new Map(
		hosts.flatMap((host) => addressesOf(host).map((ip) => [ip, host] as const)),
	);
	const unrecorded = rows.filter(({ ip }) => !hostAt.has(ip));
	const out: Drift[] = [];
	const arriving = new Set<string>();

	for (const host of hosts) {
		const own = rows.filter(({ ip }) => addressesOf(host).includes(ip));
		const primary = own.find(({ ip }) => ip === host.ip);
		if (!own.length) continue;
		if (expectedOff(host)) {
			const back = own.find(
				(row) => row.misses === 0 && isSettled(row.streak, row.upSince, now),
			);
			if (host.status === "offline" && back)
				out.push({
					key: `returned:${host.id}`,
					kind: "returned",
					hostId: host.id,
					ip: back.ip,
				});
			continue;
		}
		const target = primary
			? movedTo(primary, unrecorded, sightings, host.id, input.macs)
			: null;
		if (target) arriving.add(target.row.ip);
		const taken = primary?.misses === 0;
		if (
			target &&
			// As patient as with a new device: separate looks, half an hour apart.
			isSettled(target.row.streak, target.row.upSince, now) &&
			(taken || own.every((row) => isSilent(row, now)))
		) {
			// A name may be copied. With someone else at the old address it proves too little.
			if (taken && target.by === "name")
				out.push({
					key: `unclear:${host.id}:${target.row.ip}`,
					kind: "unclear",
					hostId: host.id,
					ip: host.ip,
					to: target.row.ip,
				});
			else
				out.push({
					key: `moved:${host.id}:${target.row.ip}`,
					kind: "moved",
					hostId: host.id,
					from: host.ip,
					to: target.row.ip,
					proof: target.proof,
					by: target.by,
					sure: target.sure,
					taken,
					usuallyOn: isWatched(host, primary, input),
				});
			continue;
		}
		// What the newcomer at the old address runs says nothing about this device.
		if (target && taken) continue;
		// A device with several addresses is silent only when all of them are.
		if (primary && own.every((row) => row.misses > 0)) {
			if (!own.every((row) => isSilent(row, now))) continue;
			const since = primary.missedSince ?? primary.lastSeen;
			const watched = isWatched(host, primary, input);
			out.push({
				key: `silent:${host.id}`,
				kind: "silent",
				hostId: host.id,
				ip: host.ip,
				since,
				usuallyOn: watched,
				maybeMoved: target ? (target.sure ? "sure" : "unsure") : null,
				to: target?.row.ip ?? null,
			});
			if (
				watched &&
				primary.misses >= thresholds.absentLooks &&
				now.getTime() - Date.parse(since) >= thresholds.absentForMs
			)
				// The date makes a later absence a new question.
				out.push({
					key: `absent:${host.id}:${since.slice(0, 10)}`,
					kind: "absent",
					hostId: host.id,
					since,
				});
			continue;
		}
		for (const row of own.filter(({ misses }) => misses === 0))
			comparePorts(row, host, services, isWatched(host, row, input), now, out);
	}

	for (const service of services) {
		const app = input.apps?.[service.id];
		const row = sightings.get(service.ip);
		// A proxy that is down itself is one report, not one for each name.
		if (
			!app?.missedSince ||
			!isSilent(app, now) ||
			!isBehindProxy(service) ||
			!input.allows(service.ip) ||
			row?.misses !== 0 ||
			row.ports[service.port]?.misses !== 0
		)
			continue;
		const proxy = hostAt.get(service.ip);
		out.push({
			key: `app:${service.id}`,
			kind: "app-down",
			serviceId: service.id,
			name: service.domain ?? service.name,
			ip: service.ip,
			port: service.port,
			since: app.missedSince,
			usuallyOn: !proxy || isWatched(proxy, row, input),
		});
	}

	for (const row of unrecorded)
		if (
			!arriving.has(row.ip) &&
			!row.baseline &&
			row.misses === 0 &&
			isSettled(row.answers, row.firstSeen, now) &&
			!input.removed.some((gone) => isRemoved(row, gone, now))
		)
			out.push({ key: `new:${row.ip}`, kind: "new-device", ip: row.ip });
	return out.filter(({ key }) => !input.declined(key));
}

/** The address answers, but none of the services that were there does. */
export function isEmptied({ misses, ports }: Sighting): boolean {
	const ran = Object.values(ports).filter(({ service }) => service);
	return (
		misses === 0 &&
		ran.length > 0 &&
		ran.every((port) => port.misses >= 2 || port.nextService || port.nextKey)
	);
}

function comparePorts(
	row: Sighting,
	host: Host,
	services: readonly Service[],
	watched: boolean,
	now: Date,
	out: Drift[],
) {
	const { ip } = row;
	const own = services.filter(
		(s) => s.host === host.id || addressesOf(host).includes(s.ip),
	);
	const allGone = isEmptied(row);
	for (const [number, sight] of Object.entries(row.ports)) {
		const port = Number(number);
		const here = own.filter((s) => s.ip === ip && s.port === port);
		const recorded = here.find((s) => !isBehindProxy(s));
		const first = recorded ?? here[0];
		if (first && isSilent(sight, now)) {
			out.push({
				key: `down:${first.id}`,
				kind: "service-down",
				serviceId: first.id,
				also: here.flatMap(({ id }) => (id === first.id ? [] : [id])),
				hostId: host.id,
				ip,
				port,
				since: sight.missedSince ?? sight.lastSeen,
				usuallyOn: watched,
				allGone,
			});
			continue;
		}
		if (sight.misses > 0) continue;
		const { nextKey, nextService } = sight;
		if (nextKey && isSettled(nextKey.looks, nextKey.since, now))
			out.push({
				key: `key:${ip}:${port}:${nextKey.value.slice(0, 16)}`,
				kind: "changed-key",
				ip,
				port,
				serviceId: recorded?.id ?? null,
				since: nextKey.since,
			});
		if (
			recorded &&
			nextService &&
			nextService.value.confidence >= thresholds.confidence &&
			isSettled(nextService.looks, nextService.since, now)
		)
			out.push({
				key: `service:${recorded.id}:${nextService.value.service}`,
				kind: "changed-service",
				ip,
				port,
				serviceId: recorded.id,
				next: nextService.value,
				since: nextService.since,
			});
		if (
			!recorded &&
			// Behind names, only a proxy is something of its own. Else it is the service itself, twice.
			(!here.length || proxies.has(sight.service ?? "")) &&
			!sight.baseline &&
			!nextService &&
			sight.service &&
			sight.confidence >= thresholds.confidence &&
			isSettled(sight.opens, sight.firstSeen, now)
		) {
			// Often recorded already under its name or another port. Never add it twice.
			const label = words(serviceLabel(sight));
			const service = words(sight.service);
			const known = own.some((s) => {
				const text = words(`${s.id} ${s.name}`);
				return text.includes(label) || text.includes(service);
			});
			if (!known)
				out.push({
					key: `new-service:${ip}:${port}:${sight.service}`,
					kind: "new-service",
					ip,
					port,
					hostId: host.id,
				});
		}
	}
}
