import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { intToIp, ipToInt, parseCidr } from "./scope";
import type { Cidr, DiscoveryScope } from "./types";

type Interfaces = ReturnType<typeof networkInterfaces>;

export interface HostNetwork {
	interfaces: Interfaces;
	inContainer: boolean;
}

/** The hub's own interfaces, read when a scan starts. */
export function hostNetwork(): HostNetwork {
	return {
		interfaces: networkInterfaces(),
		inContainer: existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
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
