import type { DnsAdapter, DnsRecord, HealthResult } from "./types";

export interface TechnitiumConfig {
	baseUrl: string; // e.g. http://192.0.2.10:5380
	token: string; // Technitium Administration -> Users -> Create Token
}

interface TechnitiumApiResponse<T = Record<string, unknown>> {
	status: "ok" | "error";
	errorMessage?: string;
	response?: T;
}

export function createTechnitiumAdapter(config: TechnitiumConfig): DnsAdapter {
	const base = config.baseUrl.replace(/\/$/, "");

	async function call<T>(
		endpoint: string,
		params: Record<string, string | number | undefined> = {},
	): Promise<T> {
		const qs = new URLSearchParams({ token: config.token });
		for (const [k, v] of Object.entries(params)) {
			if (v !== undefined) qs.set(k, String(v));
		}
		const res = await fetch(`${base}${endpoint}?${qs.toString()}`, {
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error(`Technitium HTTP ${res.status}`);
		const data = (await res.json()) as TechnitiumApiResponse<T>;
		if (data.status !== "ok")
			throw new Error(data.errorMessage || "Technitium API error");
		return (data.response ?? {}) as T;
	}

	return {
		driver: "technitium",

		async healthCheck(): Promise<HealthResult> {
			const start = Date.now();
			try {
				const resp = await call<{ version?: string }>("/api/user/session/get");
				return {
					ok: true,
					latencyMs: Date.now() - start,
					version: resp.version,
				};
			} catch (err) {
				return {
					ok: false,
					latencyMs: Date.now() - start,
					detail: err instanceof Error ? err.message : String(err),
				};
			}
		},

		async listZones(): Promise<string[]> {
			const resp = await call<{ zones?: Array<{ name: string }> }>(
				"/api/zones/list",
			);
			return (resp.zones ?? []).map((z) => z.name);
		},

		async listRecords(zone: string): Promise<DnsRecord[]> {
			const resp = await call<{
				records?: Array<{
					name: string;
					type: string;
					ttl: number;
					rData?: { ipAddress?: string; cname?: string; text?: string };
				}>;
			}>("/api/zones/records/get", { domain: zone, zone, listZone: "true" });
			return (resp.records ?? []).map((r) => ({
				domain: r.name,
				type: r.type,
				ttl: r.ttl,
				value: r.rData?.ipAddress ?? r.rData?.cname ?? r.rData?.text ?? "",
			}));
		},

		async upsertRecord(zone: string, record: DnsRecord) {
			const params: Record<string, string | number | undefined> = {
				domain: record.domain,
				zone,
				type: record.type,
				ttl: record.ttl ?? 300,
				overwrite: "true",
			};
			if (record.type === "A" || record.type === "AAAA")
				params.ipAddress = record.value;
			else if (record.type === "CNAME") params.cname = record.value;
			else if (record.type === "TXT") params.text = record.value;

			await call("/api/zones/records/add", params);
			return {
				ok: true,
				detail: `Upserted ${record.type} ${record.domain} -> ${record.value}`,
			};
		},

		async deleteRecord(zone: string, record) {
			const params: Record<string, string | undefined> = {
				domain: record.domain,
				zone,
				type: record.type,
			};
			if (record.type === "A" || record.type === "AAAA")
				params.ipAddress = record.value;
			else if (record.type === "CNAME") params.cname = record.value;
			else if (record.type === "TXT") params.text = record.value;

			await call("/api/zones/records/delete", params);
			return { ok: true };
		},
	};
}
