export type ProviderKind =
	| "dns"
	| "proxy"
	| "vpn"
	| "media"
	| "arr"
	| "downloader"
	| "docker"
	| "nas"
	| "smarthome"
	| "monitoring";

export interface HealthResult {
	ok: boolean;
	latencyMs: number;
	version?: string;
	detail?: string;
}

export interface DnsRecord {
	domain: string;
	type: "A" | "AAAA" | "CNAME" | "TXT" | "SRV" | string;
	value: string;
	ttl?: number;
}

export interface DnsAdapter {
	readonly driver: "technitium" | "pihole" | "adguard" | "cloudflare";
	healthCheck(): Promise<HealthResult>;
	listZones(): Promise<string[]>;
	listRecords(zone: string): Promise<DnsRecord[]>;
	upsertRecord(
		zone: string,
		record: DnsRecord,
	): Promise<{ ok: boolean; detail?: string }>;
	deleteRecord(
		zone: string,
		record: Pick<DnsRecord, "domain" | "type" | "value">,
	): Promise<{ ok: boolean }>;
}

export interface ProxyHost {
	id: string | number;
	domains: string[];
	forwardScheme: "http" | "https";
	forwardHost: string;
	forwardPort: number;
	sslEnabled: boolean;
	enabled: boolean;
}

export interface ProxyAdapter {
	readonly driver: "npm" | "caddy" | "traefik";
	healthCheck(): Promise<HealthResult>;
	listHosts(): Promise<ProxyHost[]>;
	createHost(input: {
		domains: string[];
		forwardScheme: "http" | "https";
		forwardHost: string;
		forwardPort: number;
		certificateId?: number | string;
		forceSsl?: boolean;
		allowWebsocket?: boolean;
		advancedConfig?: string;
	}): Promise<ProxyHost>;
}

export interface VpnDevice {
	id: string;
	name: string;
	addresses: string[];
	online: boolean;
	tags: string[];
}

export interface VpnAdapter {
	readonly driver: "tailscale";
	healthCheck(): Promise<HealthResult>;
	listDevices(): Promise<VpnDevice[]>;
}

export interface ArrQueueItem {
	id: number;
	title: string;
	status: string;
	sizeBytes: number;
	sizeLeftBytes: number;
	timeLeft?: string;
	protocol?: string;
}

export interface ArrAdapter {
	readonly driver: "radarr" | "sonarr" | "lidarr" | "bazarr" | "prowlarr";
	healthCheck(): Promise<HealthResult>;
	getQueue(): Promise<ArrQueueItem[]>;
}

export interface MediaRequestItem {
	id: number;
	type: "movie" | "tv";
	title: string;
	requestedBy: string;
	status: number;
	createdAt: string;
}

export interface MediaRequestsAdapter {
	readonly driver: "overseerr" | "jellyseerr";
	healthCheck(): Promise<HealthResult>;
	listPendingRequests(): Promise<MediaRequestItem[]>;
	approveRequest(requestId: number): Promise<{ ok: boolean }>;
}

export interface SmartHomeEntity {
	entityId: string;
	state: string;
	friendlyName: string;
	domain: string;
	lastChanged: string;
}

export interface SmartHomeAdapter {
	readonly driver: "home-assistant";
	healthCheck(): Promise<HealthResult>;
	listEntities(domain?: string): Promise<SmartHomeEntity[]>;
	callService(
		domain: string,
		service: string,
		entityId: string,
		data?: Record<string, unknown>,
	): Promise<{ ok: boolean }>;
}
