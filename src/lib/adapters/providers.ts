/** Safe to use from the browser. No provider credentials are returned. */
export const drivers = [
	"technitium",
	"pihole",
	"npm",
	"caddy",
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
	"home-assistant",
	"sabnzbd",
	"nzbget",
	"synology",
	"ugreen",
] as const;
export type Driver = (typeof drivers)[number];
export const driverLabels: Record<Driver, string> = {
	technitium: "Technitium DNS",
	pihole: "Pi-hole",
	npm: "NGINX Proxy Manager",
	caddy: "Caddy",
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
	"home-assistant": "Home Assistant",
	sabnzbd: "SABnzbd",
	nzbget: "NZBGet",
	synology: "Synology NAS",
	ugreen: "UGREEN NAS",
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
		| "upcoming";
	status: string;
	detail?: string;
	progress?: number;
	labels?: Record<string, string>;
}

/** Why a certificate does not validate: past its end date, for another name, or anything else. */
export const certificateProblems = ["expired", "name", "authority"] as const;
export type CertificateProblem = (typeof certificateProblems)[number];

export interface Reading {
	ok: boolean;
	checkedAt: string;
	detail: string;
	items: ReadingItem[];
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

/** Admin-selectable automatic check intervals in minutes. Off unless an admin picks one. */
export const scheduleIntervals = [15, 60, 360, 1440] as const;
export type ScheduleInterval = (typeof scheduleIntervals)[number];
export const scheduleLabels: Record<ScheduleInterval, string> = {
	15: "Every 15 minutes",
	60: "Every hour",
	360: "Every 6 hours",
	1440: "Every day",
};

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
	/** When a check last succeeded against the saved target; kept when a later check fails. */
	lastOkAt?: string;
	schedule?: ProviderSchedule;
}
