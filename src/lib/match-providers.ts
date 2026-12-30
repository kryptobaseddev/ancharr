import type { Driver, Provider } from "#/lib/adapters/providers";

/** Where a device is recorded. */
interface At {
	ip: string;
	aliasIps?: readonly string[];
	role?: string;
}

/** A dedicated bridge can share an address with a host from an older reading. */
export const isBridgeRole = (role: string) =>
	/\b(?:homebridge|smart[ -]home bridge|zigbee bridge|hue bridge)\b/i.test(
		role,
	);

/** Keep address matching for unclassified records, never for explicitly non-storage profiles. */
export const acceptsNasReadings = (role = "") =>
	!isBridgeRole(role) &&
	!/^(?:Network host|Network appliance|Peripheral)$/i.test(role);

/**
 * Saved NAS connections at exactly this device's address or an alias; never a network call. One
 * saved by name matches nothing: the address it is pinned to may be the proxy in front of the NAS.
 */
export const matchNasProviders = (
	host: At,
	providers: readonly Provider[],
): Provider[] =>
	acceptsNasReadings(host.role)
		? matchDeviceProviders(host, providers, ["synology", "ugreen"])
		: [];

/** Saved connections of these kinds at exactly this device's address or an alias. */
export function matchDeviceProviders(
	host: At,
	providers: readonly Provider[],
	drivers: readonly Driver[],
): Provider[] {
	const ips = new Set(
		[host.ip, ...(host.aliasIps ?? [])]
			.map((ip) => ip.trim().toLowerCase())
			.filter(Boolean),
	);
	return providers.filter(({ driver, baseUrl }) => {
		if (!drivers.includes(driver)) return false;
		try {
			return ips.has(new URL(baseUrl).hostname.toLowerCase());
		} catch {
			return false;
		}
	});
}
