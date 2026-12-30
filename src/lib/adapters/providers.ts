/** Safe to use from the browser. No provider credentials are returned. */
export const drivers = [
	"technitium",
	"pihole",
	"adguard",
	"npm",
	"caddy",
	"traefik",
	"docker",
	"tailscale",
	"radarr",
	"sonarr",
	"lidarr",
	"bazarr",
	"prowlarr",
	"overseerr",
	"plex",
	"tautulli",
	"jellyfin",
	"home-assistant",
	"sabnzbd",
	"nzbget",
	"qbittorrent",
	"synology",
	"ugreen",
	"beszel",
	"unifi",
	"opnsense",
] as const;
export type Driver = (typeof drivers)[number];

/** Drivers that report *arr queues, missing items, calendars, or media health. */
export const MEDIA_AUTOMATION_DRIVERS = [
	"radarr",
	"sonarr",
	"lidarr",
	"bazarr",
	"prowlarr",
] as const satisfies readonly Driver[];

export const driverLabels: Record<Driver, string> = {
	technitium: "Technitium DNS",
	pihole: "Pi-hole",
	adguard: "AdGuard Home",
	npm: "NGINX Proxy Manager",
	caddy: "Caddy",
	traefik: "Traefik",
	docker: "Docker connector",
	tailscale: "Tailscale",
	radarr: "Radarr",
	sonarr: "Sonarr",
	lidarr: "Lidarr",
	bazarr: "Bazarr",
	prowlarr: "Prowlarr",
	overseerr: "Overseerr",
	plex: "Plex",
	tautulli: "Tautulli",
	jellyfin: "Jellyfin",
	"home-assistant": "Home Assistant",
	sabnzbd: "SABnzbd",
	nzbget: "NZBGet",
	qbittorrent: "qBittorrent",
	synology: "Synology NAS",
	ugreen: "UGREEN NAS",
	beszel: "Beszel",
	unifi: "UniFi Network",
	opnsense: "OPNsense",
};

export interface ReadingItem {
	id: string;
	name: string;
	kind:
		| "stream"
		| "transfer"
		| "request"
		| "service"
		| "container"
		| "device"
		| "drive"
		| "dns"
		| "route"
		| "scene"
		| "room"
		| "missing"
		| "upcoming"
		| "library"
		| "activity";
	status: string;
	detail?: string;
	progress?: number;
	labels?: Record<string, string>;
}

/** Why a certificate does not validate: past its end date, for another name, or anything else. */
export const certificateProblems = ["expired", "name", "authority"] as const;
export type CertificateProblem = (typeof certificateProblems)[number];

/** Devices kept from one server, those seen last first. */
export const maxSeenDevices = 256;

/** A device that a DNS server, DHCP server or router knows. Network text: capped and never an instruction. */
export interface SeenDevice {
	/** Lower case with colons. Missing when the server does not know it. */
	mac?: string;
	/** The one seen last comes first, where the server says so. */
	addresses: SeenAddress[];
	/** The maker the server found for the MAC address: a hint, not the product. */
	maker?: string;
}

export interface SeenAddress {
	ip: string;
	/** What the server calls the device at this address. */
	name?: string;
	/** When the server last saw it here or, for a lease, gave it the address. Missing when not known. */
	at?: string;
	/** The server gave the device this address and still keeps it for it. */
	leased?: true;
}

/** Processor and memory use in percent and the temperature in °C; what nobody reported is missing. */
export interface Vitals {
	cpu?: number;
	memory?: number;
	temperature?: number;
}

export interface BackupReading {
	name: string;
	lastSuccessAt: string | null;
	lastAttemptAt: string | null;
}

export interface Reading {
	ok: boolean;
	checkedAt: string;
	detail: string;
	items: ReadingItem[];
	/** Backup outcomes beside the items; a null date means not known. */
	backups?: BackupReading[];
	/** Beside the items: values of a moment are no status, no alert, no count and no knowledge. */
	vitals?: Vitals;
	/** The certificate of a pinned HTTPS connection, as last seen on the connection itself. */
	certificate?: {
		expiresAt: string;
		/** A valid certificate was replaced by a later one here, so renewal works. */
		renewed?: true;
		/** It validated here before and no longer does; the key is still the same. */
		invalid?: CertificateProblem;
	};
	/** Which path produced the reading; absent on readings saved before schedules existed. */
	trigger?: "manual" | "scheduled";
}

/** Admin-selectable automatic check intervals in minutes. */
export const scheduleIntervals = [15, 60, 360, 1440] as const;
export type ScheduleInterval = (typeof scheduleIntervals)[number];
export const scheduleLabels: Record<ScheduleInterval, string> = {
	15: "Every 15 minutes",
	60: "Every hour",
	360: "Every 6 hours",
	1440: "Every day",
};

/** Servers that know device names, which count for a day after a reading (deviceHeardMs). */
export const nameDrivers: ReadonlySet<Driver> = new Set([
	"technitium",
	"pihole",
	"adguard",
	"unifi",
	"opnsense",
]);

/**
 * How often a new connection is checked: the types where it helps and seldom notifies. Each check only
 * reads, in one to some 60 requests, and adds a line to the audit log, which is kept for good: hence hourly.
 * Beszel's chart covers only the last hour. The README lists what each type is asked and signals.
 */
const quietIntervals = {
	technitium: 60,
	pihole: 60,
	adguard: 60,
	npm: 60,
	caddy: 60,
	traefik: 60,
	docker: 60,
	bazarr: 60,
	prowlarr: 60,
	overseerr: 60,
	synology: 60,
	ugreen: 60,
	beszel: 15,
	unifi: 60,
	opnsense: 60,
} as const satisfies Partial<Record<Driver, ScheduleInterval>>;
export const defaultIntervals: Partial<Record<Driver, ScheduleInterval>> =
	quietIntervals;

const downloads = "each change in the downloads can send a notification";
const playback = "each start, pause or end of playback can send a notification";
/** Why every other type waits for an admin. */
export const offByDefault: Partial<Record<Driver, string>> = {
	tailscale:
		"each phone or laptop that goes offline or comes back can send a notification",
	radarr: downloads,
	sonarr: downloads,
	lidarr: downloads,
	sabnzbd: downloads,
	nzbget: downloads,
	qbittorrent: `${downloads}, and qBittorrent may block Ancharr's address after many tries with a wrong key`,
	plex: playback,
	tautulli: playback,
	jellyfin: playback,
	"home-assistant":
		"Home Assistant counts a check with an expired token as a failed sign-in and may block Ancharr's address",
} satisfies Record<Exclude<Driver, keyof typeof quietIntervals>, string>;

/** The longest wait after failed checks that run by default, so a device that was off is back soon. */
export const defaultBackoffMinutes = 240;

export interface ProviderSchedule {
	intervalMinutes: ScheduleInterval;
	nextAt: string;
	/** Consecutive failed automatic checks; drives backoff. */
	failures: number;
}

export interface Provider {
	id: string;
	driver: Driver;
	name: string;
	baseUrl: string;
	/** Set when requests are pinned: the one address they go to, whatever baseUrl names. */
	address?: string;
	updatedAt: string;
	reading?: Reading;
	/** Home Assistant only: whether the administrator chose to save room/entity states. */
	homeStates?: boolean;
	/** Home Assistant only: whether the token is an administrator's and rooms are read. */
	homeRooms?: boolean;
	/** Home Assistant only: whether the devices its routers list are read, which needs the same token. */
	homeNetwork?: boolean;
	/** When a check last succeeded against the saved target; kept when a later check fails. */
	lastOkAt?: string;
	schedule?: ProviderSchedule;
}

/** Who asked for a title. Stored for the admin's review list and never part of a public reading. */
export const requesterLabel = "requestedBy";
/** Where a request's files would go: a path on the owner's storage, told only to the admin's own page. */
export const folderLabel = "folder";

/** One named thing in the home, beside the counts per kind that Home Assistant readings start with. */
export const homeEntityPrefix = "home-assistant:entity:";
/** Stands in a reading whose rooms Home Assistant would not give; its detail says so. */
export const homeRoomsMissingId = "home-assistant:rooms-missing";
export const isHomeEntity = ({ id }: Pick<ReadingItem, "id">): boolean =>
	id.startsWith(homeEntityPrefix);
