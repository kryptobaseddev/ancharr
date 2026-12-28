import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { macAddress } from "./identity";
import { intToIp, ipToInt, parseCidr } from "./scope";
import type { Cidr, DiscoveryScope } from "./types";

type Interfaces = ReturnType<typeof networkInterfaces>;

export interface HostNetwork {
	interfaces: Interfaces;
	inContainer: boolean;
	/** The table of devices the host itself keeps, as text, when the owner shared it. */
	deviceTable?: () => string | null;
}

/** Where compose.yaml offers to mount the host's /proc/1/net/arp. */
const deviceTablePath = "/run/ancharr/host-arp";

function readDeviceTable(): string | null {
	try {
		return readFileSync(deviceTablePath, "utf8");
	} catch {
		// Not shared, which is the default, or not readable: scans work without it.
		return null;
	}
}

/** Bridges of Docker, Podman and libvirt, and the container ends on them. A NAS may name its LAN bridge br0. */
const containerDevice = /^(?:docker|veth|podman|virbr|cni|br-[0-9a-f]{12}$)/;

export interface HardwareAt {
	mac: string | null;
	/** Hardware addresses this scan has seen at several addresses, so they tell no device. */
	shared: string[];
}

/**
 * Which hardware address is at an IPv4 address, from the text of the host's /proc/net/arp. One
 * reader per scan: a repeater or router answers for several devices, and the table may show that
 * only later, so it remembers every address it saw.
 */
export function hardwareReader(
	read: () => string | null,
): (ip: string) => HardwareAt {
	const seenAt = new Map<string, Set<string>>();
	return (ip) => {
		const here = new Set<string>();
		for (const line of (read() ?? "").split("\n")) {
			const [address, , flags, hardware, , device = ""] = line
				.trim()
				.split(/\s+/);
			const mac = macAddress(hardware);
			// 0x2: the device answered. Without it the entry is only a question.
			if (!mac || !(Number(flags) & 2) || containerDevice.test(device))
				continue;
			seenAt.set(mac, (seenAt.get(mac) ?? new Set()).add(address));
			if (address === ip) here.add(mac);
		}
		const [mac] = here;
		const shared = [...seenAt].flatMap(([one, at]) =>
			at.size > 1 ? [one] : [],
		);
		return {
			mac: here.size === 1 && !shared.includes(mac) ? mac : null,
			shared,
		};
	};
}

/** The hub's own interfaces, read when a scan starts. */
export function hostNetwork(): HostNetwork {
	return {
		interfaces: networkInterfaces(),
		inContainer: existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
		deviceTable: readDeviceTable,
	};
}

/**
 * The container's own networks. Inside a container the hub's interfaces show the bridge
 * (gateway included), not the LAN. Outside one, nothing is excluded.
 */
export function containerExclusions(
	interfaces: Interfaces = networkInterfaces(),
	inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
): Cidr[] {
	if (!inContainer) return [];
	const ranges = new Set<Cidr>();
	for (const list of Object.values(interfaces))
		for (const entry of list ?? []) {
			if (entry.family !== "IPv4" || entry.internal) continue;
			const prefix = entry.netmask
				.split(".")
				.reduce(
					(bits, part) =>
						bits + (Number(part).toString(2).match(/1/g)?.length ?? 0),
					0,
				);
			const size = 2 ** (32 - prefix);
			const start = Math.floor(ipToInt(entry.address) / size) * size;
			ranges.add(`${intToIp(start)}/${prefix}`);
		}
	return [...ranges];
}

export interface ExclusionPlan {
	/** Container subnets excluded from the scan. */
	excluded: Cidr[];
	/**
	 * Container subnets kept because they overlap a range the owner confirmed: host or
	 * macvlan networking puts the hub on the LAN itself, and the confirmation wins.
	 */
	overlaps: Cidr[];
	/**
	 * The hub's own addresses inside a confirmed range. On macvlan the container cannot
	 * reach its own host's LAN address, so that host shows as unanswered.
	 */
	hubAddresses: string[];
}

/** What a scan of this scope will exclude, for startDiscovery and the Start screen. */
export function planExclusions(
	scope: DiscoveryScope,
	network: HostNetwork = hostNetwork(),
): ExclusionPlan {
	const confirmed = scope.ranges
		.map((r) => parseCidr(r.cidr))
		.filter((r) => r !== null);
	const overlapsConfirmed = (start: number, end: number): boolean =>
		confirmed.some((r) => start <= r.end && end >= r.start);
	const plan: ExclusionPlan = { excluded: [], overlaps: [], hubAddresses: [] };
	for (const cidr of containerExclusions(
		network.interfaces,
		network.inContainer,
	)) {
		const range = parseCidr(cidr);
		if (!range) continue;
		if (overlapsConfirmed(range.start, range.end)) plan.overlaps.push(cidr);
		else plan.excluded.push(cidr);
	}
	for (const list of Object.values(network.interfaces))
		for (const entry of list ?? []) {
			if (entry.family !== "IPv4" || entry.internal) continue;
			const n = ipToInt(entry.address);
			if (overlapsConfirmed(n, n)) plan.hubAddresses.push(entry.address);
		}
	return plan;
}
