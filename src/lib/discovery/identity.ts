import { thresholds } from "#/lib/curator/types";
import type { AskedHost, HomeKind } from "./self-description";
import { untrusted } from "./text";

/**
 * One record per device from what the servers at home say about it. Pure and browser-safe. It holds
 * MAC addresses, so it goes to signed-in people and to Ancharr's own rules, never into a prompt.
 */

/** One device at one address, by one server. Names and makers are network text. */
export interface DeviceObservation {
	mac?: string;
	ip: string;
	/** What the server calls it at this address. */
	name?: string;
	maker?: string;
	/** The name of the connection that said so. */
	source: string;
	/** When that server last saw it here, or gave it this address. Null when it does not say. */
	at: string | null;
	/** It gave the device this address and still keeps it for it; it may not have seen it since. */
	leased?: true;
	/** Weaker than a server that keeps track of devices: a name server, and last the device itself. */
	by?: "name-server" | "device";
	/** What the device says it is. */
	kind?: HomeKind;
	product?: string;
}

export interface KnownDevice {
	mac: string | null;
	/** The device made its MAC address up, as phones do. It can change, and it proves nothing. */
	randomMac: boolean;
	addresses: string[];
	/** Who made the network part, by its MAC address: a hint, never the product. */
	maker: string | null;
	/** Every sighting as it was, the newest first, also where they disagree. */
	observations: DeviceObservation[];
}

/** A device at one of its addresses, with the name that belongs to that address. */
export interface DeviceAt extends KnownDevice {
	name: string | null;
	/** Only the device itself gives that name. */
	ownName?: true;
}

/** A MAC address in lower case with colons, or undefined for anything else. */
export function macAddress(value: unknown): string | undefined {
	const mac =
		typeof value === "string"
			? value.trim().toLowerCase().replaceAll("-", ":")
			: "";
	return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) &&
		mac !== "00:00:00:00:00:00"
		? mac
		: undefined;
}

/** Whether the "locally administered" bit is set: no maker gave the device this MAC address. */
export const isRandomMac = (mac: string): boolean =>
	(Number.parseInt(mac.slice(0, 2), 16) & 2) !== 0;

const newestFirst = (a: DeviceObservation, b: DeviceObservation) =>
	(b.at ?? "").localeCompare(a.at ?? "");

/** Two sightings this close say the same: a server looks at its neighbors about once a minute. */
const sameTimeMs = 2 * 60_000;

/**
 * Where the device is now: for IPv4 and IPv6 each the address seen last. Several when they were seen
 * together, as behind a repeater. A newer sighting elsewhere ends an older one.
 */
function placesOf({ mac, observations }: KnownDevice): string[] {
	const own = observations.filter((one) => !mac || one.mac === mac);
	return [false, true].flatMap((v6) => {
		const family = own.filter(({ ip }) => ip.includes(":") === v6);
		const last = family[0]?.at;
		const places = new Set(
			family
				.filter(
					({ at }) =>
						!last || (at && Date.parse(last) - Date.parse(at) <= sameTimeMs),
				)
				.map(({ ip }) => ip),
		);
		return last || places.size === 1 ? [...places] : [];
	});
}

/** A MAC address in any notation, or what looks like a key. */
const macInside =
	/(?:^|[^0-9a-f])(?:[0-9a-f]{2}[-.:]?){5}[0-9a-f]{2}(?:$|[^0-9a-f])/i;
const keyShaped =
	/^(?:sk|pk|rk)-|(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{20}|(?:(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{4,}(?:-|$)){4}/i;

/** Words somebody typed that can stand beside a device: one plain line, no key, no MAC address. */
export const isPlainText = (text: string): boolean =>
	untrusted(text, text.length).text === text.replace(/ +/g, " ") &&
	!/\p{Surrogate}/u.test(text) &&
	!keyShaped.test(text) &&
	!macInside.test(text);

/** A name fit for a record: a host name, with no address, key or MAC address in it. */
function usableName({ name, mac }: DeviceObservation): string | null {
	const text = name?.trim().replace(/\.$/, "") ?? "";
	return /^(?=.*[a-z])[a-z0-9](?:[a-z0-9.-]{0,78}[a-z0-9])?$/i.test(text) &&
		!/^localhost\b/i.test(text) &&
		!macInside.test(text) &&
		!keyShaped.test(text) &&
		!(
			mac &&
			text
				.toLowerCase()
				.replace(/[^0-9a-z]/g, "")
				.includes(mac.replaceAll(":", ""))
		)
		? text
		: null;
}

/**
 * Join sightings into devices: by MAC address, else by address. A made-up MAC address joins nothing
 * by itself, and two MAC addresses are two devices, whatever address they share.
 */
export function joinObservations(
	observations: readonly DeviceObservation[],
): KnownDevice[] {
	const newest = [...observations].sort(newestFirst);
	const devices: KnownDevice[] = [];
	const add = (one: DeviceObservation, known?: KnownDevice): KnownDevice => {
		if (known) {
			known.observations.push(one);
			return known;
		}
		const device = {
			mac: one.mac ?? null,
			randomMac: one.mac !== undefined && isRandomMac(one.mac),
			addresses: [],
			maker: null,
			observations: [one],
		};
		devices.push(device);
		return device;
	};
	const byMac = new Map<string, KnownDevice>();
	for (const one of newest.filter(({ mac }) => mac)) {
		const key = isRandomMac(one.mac ?? "")
			? `${one.mac} ${one.ip}`
			: `${one.mac}`;
		byMac.set(key, add(one, byMac.get(key)));
	}
	const holders = holdersOf(devices);
	const byAddress = new Map<string, KnownDevice>();
	for (const one of newest.filter(({ mac }) => !mac))
		byAddress.set(
			one.ip,
			add(one, holders.get(one.ip) ?? byAddress.get(one.ip)),
		);
	for (const device of devices) {
		device.observations.sort(newestFirst);
		device.addresses = [...new Set(device.observations.map(({ ip }) => ip))];
		device.maker = device.randomMac
			? null
			: (device.observations.find(({ maker }) => maker)?.maker ?? null);
	}
	return devices;
}

/** What the device itself was last known by at this address. */
const lastAt = ({ mac, observations }: KnownDevice, ip: string) =>
	observations.find((one) => one.ip === ip && (!mac || one.mac === mac));

/** Who has each address: the one seen there last, or null when several claim it and their times do not tell. */
function holdersOf(
	devices: readonly KnownDevice[],
): Map<string, KnownDevice | null> {
	const claims = new Map<string, { device: KnownDevice; at: string }[]>();
	for (const device of devices)
		for (const ip of placesOf(device)) {
			const claim = { device, at: lastAt(device, ip)?.at ?? "" };
			claims.set(ip, [...(claims.get(ip) ?? []), claim]);
		}
	return new Map(
		[...claims].map(([ip, all]) => {
			const [first, second] = all.sort((a, b) => b.at.localeCompare(a.at));
			const clear =
				!second || (all.every(({ at }) => at) && second.at < first.at);
			return [ip, clear ? first.device : null];
		}),
	);
}

/** Since when a name must be from to count: a sighting may be a little older, if the caller says so. */
export interface NamedSince {
	since: string;
	graceMs?: number;
}

/**
 * Whether a name is new enough. A device gets its lease before anyone sees it, and renewing does not
 * change the time, so a lease may be older: up to one round of scans.
 */
function isRecent(
	{ at, leased }: DeviceObservation,
	{ since, graceMs = 0 }: NamedSince,
): boolean {
	const early = leased ? thresholds.nextScanMs : graceMs;
	return at !== null && Date.parse(at) >= Date.parse(since) - early;
}

const trust = ({ by }: DeviceObservation) =>
	by === "device" ? 2 : by === "name-server" ? 1 : 0;

/** A name made of the address says nothing about the device. */
const ofAddress = /\d+[-.]\d+[-.]\d+[-.]\d+/;

/** The same devices with what the last scan heard from them and from the name server. */
export function withAsked(
	devices: readonly KnownDevice[],
	asked: readonly AskedHost[],
): KnownDevice[] {
	const holders = holdersOf(devices);
	return joinObservations([
		...devices.flatMap(({ observations }) => observations),
		...asked.flatMap(({ ip, at, says, dnsName, mac }): DeviceObservation[] => {
			const holder = holders.get(ip);
			// Another device got the address since, so this was not about it.
			const lease = holder?.observations.find((o) => o.leased && o.ip === ip);
			if (lease?.at && lease.at > at) return [];
			const name = says?.name;
			return [
				// A repeater shows its own hardware address here, so a server that knows better wins.
				...(mac && holder !== null && (holder?.mac ?? mac) === mac
					? [{ ip, at, mac, source: "This server’s device table" }]
					: []),
				...(dnsName && !ofAddress.test(dnsName)
					? [
							{
								ip,
								at,
								name: dnsName,
								source: "Name server",
								by: "name-server" as const,
							},
						]
					: []),
				...(says
					? [
							{
								ip,
								at,
								source: "The device itself",
								by: "device" as const,
								...(name && !ofAddress.test(name) && { name }),
								...(says.kind && { kind: says.kind }),
								...(says.product && { product: says.product }),
							},
						]
					: []),
			];
		}),
	]);
}

/** What the device at this address says it is. Its own claim, and never more than that. */
export const ownWords = (
	{ observations }: Pick<KnownDevice, "observations">,
	ip: string,
): DeviceObservation | undefined =>
	observations.find(
		(one) => one.ip === ip && one.by === "device" && (one.kind || one.product),
	);

/** The device that has this address now, with its name there. Null when that is not known. */
export function deviceAt(
	devices: readonly KnownDevice[],
	ip: string,
	named?: NamedSince,
): DeviceAt | null {
	const device = holdersOf(devices).get(ip);
	if (!device) return null;
	const naming = device.observations
		.filter((one) => one.ip === ip && (!named || isRecent(one, named)))
		.sort((a, b) => trust(a) - trust(b))
		.find((one) => usableName(one) !== null);
	return {
		...device,
		name: naming ? usableName(naming) : null,
		...(naming?.by === "device" && { ownName: true }),
	};
}

export interface MacAt {
	mac: string;
	/** When it was last seen there, or got the address. */
	at: string | null;
	leased?: true;
	/** Every address the servers know for it. */
	addresses: string[];
}

/** Which MAC address is where now, by address. */
export function macsByAddress(
	devices: readonly KnownDevice[],
): Map<string, MacAt> {
	return new Map(
		[...holdersOf(devices)].flatMap(([ip, device]) => {
			const last = device && lastAt(device, ip);
			return device?.mac && last
				? [
						[
							ip,
							{
								mac: device.mac,
								at: last.at,
								...(last.leased && { leased: last.leased }),
								addresses: device.addresses,
							},
						] as const,
					]
				: [];
		}),
	);
}
