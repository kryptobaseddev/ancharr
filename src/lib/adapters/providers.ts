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

/** A device that a DNS or DHCP server knows. Network text: capped and never an instruction. */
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

export interface Reading {
	ok: boolean;
	checkedAt: string;
	detail: string;
	items: ReadingItem[];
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

/**
 * What a new connection starts with; the others are off until an admin picks an interval. Device
 * names count for a day after a reading (deviceHeardMs), so a few checks may fail before they go.
 */
export const defaultIntervals: Partial<Record<Driver, ScheduleInterval>> = {
	technitium: 60,
	pihole: 60,
	adguard: 60,
};

/** The longest wait after failed checks where names depend on it, so they are back soon and seldom go. */
export const namesBackoffMinutes = 240;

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
export const isHomeEntity = ({ id }: Pick<ReadingItem, "id">): boolean =>
	id.startsWith(homeEntityPrefix);
