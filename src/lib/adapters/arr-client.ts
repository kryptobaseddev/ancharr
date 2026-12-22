import type {
	ArrAdapter,
	ArrQueueItem,
	HealthResult,
	MediaRequestItem,
	MediaRequestsAdapter,
} from "./types";

export interface ArrConfig {
	driver: ArrAdapter["driver"];
	baseUrl: string; // e.g. http://192.0.2.10:8989
	apiKey: string;
}

export function createArrAdapter(config: ArrConfig): ArrAdapter {
	const base = config.baseUrl.replace(/\/$/, "");
	const apiVer =
		config.driver === "lidarr" || config.driver === "prowlarr" ? "v1" : "v3";

	async function call<T>(path: string): Promise<T> {
		const res = await fetch(`${base}/api/${apiVer}${path}`, {
			headers: { "X-Api-Key": config.apiKey },
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error(`${config.driver} HTTP ${res.status}`);
		return (await res.json()) as T;
	}

	return {
		driver: config.driver,

		async healthCheck(): Promise<HealthResult> {
			const start = Date.now();
			try {
				const info = await call<{ version?: string }>("/system/status");
				return {
					ok: true,
					latencyMs: Date.now() - start,
					version: info.version,
				};
			} catch (err) {
				return {
					ok: false,
					latencyMs: Date.now() - start,
					detail: err instanceof Error ? err.message : String(err),
				};
			}
		},

		async getQueue(): Promise<ArrQueueItem[]> {
			if (config.driver === "prowlarr" || config.driver === "bazarr") return [];
			const data = await call<{
				records?: Array<{
					id: number;
					title: string;
					status: string;
					size: number;
					sizeleft: number;
					timeleft?: string;
					protocol?: string;
				}>;
			}>("/queue?page=1&pageSize=25");
			return (data.records ?? []).map((r) => ({
				id: r.id,
				title: r.title,
				status: r.status,
				sizeBytes: r.size,
				sizeLeftBytes: r.sizeleft,
				timeLeft: r.timeleft,
				protocol: r.protocol,
			}));
		},
	};
}

export interface OverseerrConfig {
	baseUrl: string; // e.g. http://192.0.2.10:5055
	apiKey: string;
}

export function createOverseerrAdapter(
	config: OverseerrConfig,
): MediaRequestsAdapter {
	const base = config.baseUrl.replace(/\/$/, "");

	async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
		const res = await fetch(`${base}/api/v1${path}`, {
			...init,
			headers: {
				"X-Api-Key": config.apiKey,
				"Content-Type": "application/json",
				...(init.headers || {}),
			},
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error(`Overseerr HTTP ${res.status}`);
		return (await res.json()) as T;
	}

	return {
		driver: "overseerr",

		async healthCheck(): Promise<HealthResult> {
			const start = Date.now();
			try {
				const st = await call<{ version?: string }>("/status");
				return { ok: true, latencyMs: Date.now() - start, version: st.version };
			} catch (err) {
				return {
					ok: false,
					latencyMs: Date.now() - start,
					detail: err instanceof Error ? err.message : String(err),
				};
			}
		},

		async listPendingRequests(): Promise<MediaRequestItem[]> {
			const data = await call<{
				results?: Array<{
					id: number;
					type: "movie" | "tv";
					status: number;
					createdAt: string;
					requestedBy?: { displayName?: string };
					media?: { tmdbId?: number };
				}>;
			}>("/request?take=20&filter=pending");
			return (data.results ?? []).map((r) => ({
				id: r.id,
				type: r.type,
				title: `${r.type.toUpperCase()} #${r.media?.tmdbId ?? r.id}`,
				requestedBy: r.requestedBy?.displayName ?? "unknown",
				status: r.status,
				createdAt: r.createdAt,
			}));
		},

		async approveRequest(requestId: number) {
			await call(`/request/${requestId}/approve`, { method: "POST" });
			return { ok: true };
		},
	};
}
