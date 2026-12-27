import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { parseKnowledgeArchive } from "#/lib/kb/archive";

export function syntheticDnsProvider({
	checkedAt = new Date().toISOString(),
	items = [],
	...provider
}: Partial<Omit<Provider, "reading">> & {
	checkedAt?: string;
	items?: ReadingItem[];
} = {}): Provider {
	return {
		id: "dns-saved",
		driver: "technitium",
		name: "Private DNS",
		baseUrl: "https://192.0.2.11",
		updatedAt: checkedAt,
		...provider,
		reading: {
			ok: true,
			checkedAt,
			detail: "Synthetic saved DNS reading",
			items: [
				{
					id: "zone:lab.example",
					name: "lab.example",
					kind: "dns",
					status: "active",
					labels: { records: "read" },
				},
				...items,
			],
		},
	};
}

/** Synthetic DXP8800 home lab. Documentation addresses only; nothing here is probed. */
export const dxp8800Inventory = parseKnowledgeArchive({
	version: 1,
	inventory: {
		domain: "lab.example",
		network: {
			dns: {
				primary: "192.0.2.11",
				provider: "Technitium",
				wildcardTarget: "192.0.2.10",
			},
		},
		hosts: [
			{
				id: "nas",
				name: "Media NAS",
				role: "Storage",
				os: "UGREEN DXP8800 Plus",
				ip: "192.0.2.42",
				aliasIps: ["192.0.2.43"],
				status: "online",
				url: "https://nas.lab.example",
			},
			{
				id: "dxp8800",
				name: "UGREEN DXP8800",
				role: "Backup target",
				ip: "192.0.2.53",
				status: "planned",
			},
		],
		services: [
			{
				id: "caddy",
				name: "Caddy",
				category: "Proxy",
				ip: "192.0.2.10",
				port: 443,
				url: "https://proxy.lab.example",
			},
			{
				id: "plex",
				name: "Plex",
				category: "Media",
				ip: "192.0.2.42",
				port: 32400,
				domain: "plex.lab.example",
				url: "https://plex.lab.example",
			},
		],
	},
	facts: [],
}).inventory;
