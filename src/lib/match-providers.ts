import type { Driver, Provider } from "#/lib/adapters/providers";

/** Where a device is recorded. */
interface At {
	ip: string;
	aliasIps?: readonly string[];
}

/**
 * Saved NAS connections at exactly this device's address or an alias; never a network call. One
 * saved by name matches nothing: the address it is pinned to may be the proxy in front of the NAS.
 */
export const matchNasProviders = (
	host: At,
	providers: readonly Provider[],
): Provider[] => matchDeviceProviders(host, providers, ["synology", "ugreen"]);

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
