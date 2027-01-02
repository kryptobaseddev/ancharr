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

/**
 * Roles that denote a storage device even before pools or bays are recorded. People type a role in
 * their own words, so this is the whole list: NAS, storage, the usual NAS systems, file server and
 * backup server or target. A switch for storage traffic holds none.
 */
const storageRole =
	/\b(?:(?:nas|nasync|storage)(?! (?:switch|router|network))|(?:true|free)nas|unraid|openmediavault|omv|file ?server|backup (?:server|target))\b/i;
/** Makers of storage that also make other things, so their name alone does not outweigh those. */
const storageMaker = /\b(?:synology|dsm|qnap|ugreen)\b/i;
const networkRole =
	/\b(?:router|switch|access point|gateway|firewall|dns|network)\b/i;
/**
 * "Not a Synology NAS" and "not an Unraid NAS" deny the whole phrase, up to a comma, "but" or
 * "and". A "non-Synology NAS" is still a NAS, so "non" is not here. Global: use it with replace or
 * match, never test.
 */
const deniedPhrase =
	/\b(?:not|no|without|never) (?:an? )?(?:synology|dsm|qnap|ugreen|nasync|(?:true|free) ?nas|unraid|openmediavault|omv|nas|storage)\b(?:(?! (?:but|and)\b)[^,;:/()])*/gi;
/** "No storage", "non-storage" and "not a NAS" say the opposite. */
const negatedRole = /\b(?:non?|not|without|never) (?:an? )?\w+/gi;
const deniesStorage =
	/\b(?:non?|not|without|never) (?:an? )?(?:nas|storage)\b/i;
/**
 * Roles that name another kind of device, or a network for storage. Mixed roles such as "NAS and
 * DNS server" are storage. A NAS is often saved as a server or a computer, so those keep the
 * address fallback.
 */
const otherRole =
	/\b(?:router|switch|access point|gateway|firewall|dns|proxy|laptop|notebook|peripheral|printer|tv|camera|speaker|phone|tablet|smart home device|(?:nas|storage) network)\b|^network (?:host|appliance)$/i;

const roleWords = (role?: string | null) =>
	typeof role === "string" ? role.replace(/[\s_-]+/g, " ").trim() : "";

/** Whether the recorded role says that the device holds storage. Unknown or missing roles do not. */
export const isStorageRole = (role?: string | null): boolean => {
	const words = roleWords(role)
		.replace(deniedPhrase, "")
		.replace(negatedRole, "");
	return (
		storageRole.test(words) ||
		(storageMaker.test(words) && !networkRole.test(words))
	);
};

/**
 * Whether NAS readings at a device's address may be its own. A role that names another kind of
 * device refuses them; an unknown or unclassified one leaves the address to decide.
 */
export const acceptsNasReadings = (role?: string | null): boolean => {
	const words = roleWords(role);
	return (
		!isBridgeRole(words) &&
		!deniesStorage.test(words) &&
		(isStorageRole(words) ||
			(!words.match(deniedPhrase) && !otherRole.test(words)))
	);
};

/**
 * Whether the recorded role alone makes the device a NAS: it says storage, and nothing in it says
 * bridge or denies storage. An unknown role does not.
 */
export const isNasRole = (role?: string | null): boolean =>
	isStorageRole(role) && acceptsNasReadings(role);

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
