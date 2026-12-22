import type { HealthResult, ProxyAdapter, ProxyHost } from "./types";

export interface NpmConfig {
	baseUrl: string; // e.g. http://192.0.2.10:81
	identity: string; // NPM admin email
	secret: string; // NPM admin password
}

interface NpmProxyHostRaw {
	id: number;
	domain_names: string[];
	forward_scheme: "http" | "https";
	forward_host: string;
	forward_port: number;
	certificate_id: number;
	enabled: boolean;
}

export function createNpmAdapter(config: NpmConfig): ProxyAdapter {
	const base = config.baseUrl.replace(/\/$/, "");
	let cachedToken: { token: string; expiresAt: number } | null = null;

	async function getToken(): Promise<string> {
		if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000)
			return cachedToken.token;
		const res = await fetch(`${base}/api/tokens`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				identity: config.identity,
				secret: config.secret,
			}),
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error(`NPM auth failed (${res.status})`);
		const data = (await res.json()) as { token: string; expires?: string };
		cachedToken = {
			token: data.token,
			expiresAt: data.expires
				? Date.parse(data.expires)
				: Date.now() + 3600_000,
		};
		return cachedToken.token;
	}

	async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
		const token = await getToken();
		const res = await fetch(`${base}${path}`, {
			...init,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				...(init.headers || {}),
			},
			signal: AbortSignal.timeout(6000),
		});
		if (!res.ok) throw new Error(`NPM ${path} failed (${res.status})`);
		return (await res.json()) as T;
	}

	const mapHost = (raw: NpmProxyHostRaw): ProxyHost => ({
		id: raw.id,
		domains: raw.domain_names,
		forwardScheme: raw.forward_scheme,
		forwardHost: raw.forward_host,
		forwardPort: raw.forward_port,
		sslEnabled: raw.certificate_id > 0,
		enabled: Boolean(raw.enabled),
	});

	return {
		driver: "npm",

		async healthCheck(): Promise<HealthResult> {
			const start = Date.now();
			try {
				const res = await fetch(`${base}/api/`, {
					signal: AbortSignal.timeout(4000),
				});
				const body = (await res.json()) as {
					status?: string;
					version?: { major: number; minor: number; revision: number };
				};
				const v = body.version
					? `${body.version.major}.${body.version.minor}.${body.version.revision}`
					: undefined;
				return { ok: res.ok, latencyMs: Date.now() - start, version: v };
			} catch (err) {
				return {
					ok: false,
					latencyMs: Date.now() - start,
					detail: err instanceof Error ? err.message : String(err),
				};
			}
		},

		async listHosts(): Promise<ProxyHost[]> {
			const raw = await api<NpmProxyHostRaw[]>("/api/nginx/proxy-hosts");
			return raw.map(mapHost);
		},

		async createHost(input): Promise<ProxyHost> {
			const raw = await api<NpmProxyHostRaw>("/api/nginx/proxy-hosts", {
				method: "POST",
				body: JSON.stringify({
					domain_names: input.domains,
					forward_scheme: input.forwardScheme,
					forward_host: input.forwardHost,
					forward_port: input.forwardPort,
					certificate_id: Number(input.certificateId ?? 0),
					ssl_forced: Boolean(input.forceSsl ?? true),
					http2_support: true,
					allow_websocket_upgrade: Boolean(input.allowWebsocket ?? true),
					block_exploits: true,
					advanced_config: input.advancedConfig ?? "",
					enabled: true,
				}),
			});
			return mapHost(raw);
		},
	};
}
