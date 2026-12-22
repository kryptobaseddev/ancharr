import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	checkHostname,
	type HostnameCheck,
	type OnboardingPreview,
	routePreview,
	slug,
} from "./add-device-plan";

type Inventory = KnowledgeArchive["inventory"];

/** Values the Add Service form has already validated. */
export interface ServiceValues {
	hostId: string;
	name: string;
	category: string;
	port: string;
	scheme: "http" | "https";
	container: string;
	label: string;
}

/** Read-only plan: only `kb` can be saved today; DNS, proxy and checks stay previews. */
export interface ServicePreview
	extends Pick<OnboardingPreview, "dns" | "proxy"> {
	conflict?: string;
	hostname: HostnameCheck;
	hostName?: string;
	probe: string;
	kb: {
		id: string;
		name: string;
		category: string;
		host: string;
		ip: string;
		port: number;
		url: string;
		container?: string;
	};
}

/** Hosts a service can be recorded on; planned hardware is not running anything yet. */
export function serviceHosts(inventory: Inventory) {
	return (inventory.hosts ?? []).filter((h) => h.status !== "planned");
}

/** Same rules the server applies in prepareKnowledgeService, without contacting anything. */
export function previewService(
	inventory: Inventory,
	values: ServiceValues,
): ServicePreview {
	const host = serviceHosts(inventory).find((h) => h.id === values.hostId);
	const services = inventory.services ?? [];
	const id = slug(values.name);
	const port = Number(values.port);
	const ip = host?.ip ?? "";
	const address = ip.includes(":") ? `[${ip}]` : ip;
	const url = `${values.scheme}://${address}:${values.port}`;
	const sameId = services.find((s) => s.id === id);
	const sameAddress = services.find(
		(s) =>
			host &&
			s.port === port &&
			(s.ip === host.ip || host.aliasIps?.includes(s.ip)),
	);
	const conflict = !host
		? "Choose a recorded device."
		: sameId
			? `${sameId.name} already uses the ID ${id}. Choose another name.`
			: sameAddress
				? `${sameAddress.name} already uses ${host.ip}:${port}. Choose another port.`
				: undefined;
	const hostname = checkHostname(inventory, values.label, values.name);
	const routed = hostname.state === "available" ? hostname.fqdn : undefined;
	return {
		conflict,
		hostname,
		hostName: host?.name,
		...routePreview(inventory, routed, url, ip),
		probe: `HTTP ${url}`,
		kb: {
			id,
			name: values.name.trim(),
			category: values.category,
			host: host?.id ?? "",
			ip,
			port,
			url,
			container: values.container.trim() || undefined,
		},
	};
}
