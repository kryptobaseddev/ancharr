import { linkOptions } from "@tanstack/react-router";

export type DeviceDetailSource =
	| "devices"
	| "overview"
	| "network"
	| "onboarding";

/** Normalize an untrusted source parameter to a supported return destination. */
export function parseDeviceDetailSource(value: unknown): DeviceDetailSource {
	switch (value) {
		case "devices":
		case "overview":
		case "network":
		case "onboarding":
			return value;
		default:
			return "devices";
	}
}

/** Parse `#devices` and `#devices/<encoded-id>[?from=<source>]` without throwing on malformed hashes. */
export function parseDevicesHash(hash: string): {
	isDevices: boolean;
	deviceId?: string;
	from?: DeviceDetailSource;
} {
	const raw = hash.startsWith("#") ? hash.slice(1) : hash;
	if (raw === "devices" || raw === "devices/") return { isDevices: true };
	if (!raw.startsWith("devices/")) return { isDevices: false };
	const rest = raw.slice("devices/".length);
	const queryIndex = rest.indexOf("?");
	const segment = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
	if (!segment) return { isDevices: true };
	const rawFrom =
		queryIndex === -1
			? null
			: new URLSearchParams(rest.slice(queryIndex + 1)).get("from");
	const from = parseDeviceDetailSource(rawFrom);
	try {
		return { isDevices: true, deviceId: decodeURIComponent(segment), from };
	} catch {
		return { isDevices: true, deviceId: segment, from };
	}
}

/** Stable hash route for a device detail surface, preserving source-aware return navigation. */
export function deviceDetailHash(
	hostId: string,
	from: DeviceDetailSource = "devices",
): string {
	const encoded = encodeURIComponent(hostId);
	return from === "devices"
		? `devices/${encoded}`
		: `devices/${encoded}?from=${from}`;
}

/** Typed Router destination for the same device detail surface. */
export function deviceDetailLinkOptions(
	hostId: string,
	from: DeviceDetailSource,
) {
	return linkOptions({
		to: "/devices/$deviceId",
		params: { deviceId: hostId },
		search: { from },
		hash: "",
	});
}

/** Map both the canonical device path and legacy hashes to the hub's internal route. */
export function resolveHubLocation({
	pathname,
	hash,
	search,
}: {
	pathname: string;
	hash: string;
	search: string;
}): string {
	const legacyRoute = hash.replace(/^#/, "");
	if (legacyRoute) return legacyRoute;
	const devicePath = /^\/devices\/([^/]+)\/?$/.exec(pathname);
	return devicePath ? `devices/${devicePath[1]}${search}` : "overview";
}

/** Every signed-in workspace destination, excluding the mobile More index. */
export type DesktopPage =
	| "overview"
	| "routines"
	| "devices"
	| "network"
	| "containers"
	| "services"
	| "smart"
	| "media"
	| "downloads"
	| "requests"
	| "knowledge"
	| "connections"
	| "ai"
	| "settings"
	| "admin";

/** All navigable hub views, including the mobile More index. */
export type HubPage = DesktopPage | "more";

/** Account and administration destinations housed in the avatar menu. */
export type AccountPage = "settings" | "admin";

/** The seven primary navigation groups exposed in the compact shell. */
export type PrimaryGroupId =
	| "overview"
	| "infrastructure"
	| "smart"
	| "media"
	| "knowledge"
	| "connections"
	| "ai";

/** Workspace role context controlling which destinations appear in navigation. */
export interface NavAccess {
	sample: boolean;
	signedIn: boolean;
	isAdmin: boolean;
}

/** Primary navigation group definition with default landing route and child views. */
export interface PrimaryGroup {
	id: PrimaryGroupId;
	label: string;
	defaultPage: DesktopPage;
	pages: readonly DesktopPage[];
}

/** Mobile bottom tab definition. */
export interface MobileTab {
	id: HubPage;
	label: string;
}

/** Hash route that opens Connections at one connection's card. */
export function connectionHash(id: string): string {
	return `connections/${encodeURIComponent(id)}`;
}

/** Hash route that opens Routines at one dated checkup. */
export function checkupHash(id: string): string {
	return `routines/${encodeURIComponent(id)}`;
}

/** Whether a hash route names one connection's card, which then scrolls itself into view. */
export const opensConnection = (hash: string): boolean =>
	hash.startsWith("connections/");

/** Brings the card a link asked for into view: once per link, though a form hides and shows the cards. */
export function revealOnce(): (card: HTMLElement | null) => void {
	let shown: string | undefined;
	return (card) => {
		const { hash } = window.location;
		if (!card || hash === shown) return;
		shown = hash;
		const details = card.querySelector("details");
		if (details) details.open = true;
		card.scrollIntoView({ block: "center" });
		card.focus({ preventScroll: true });
	};
}

/** Whether a hash route names one item that scrolls itself into view. */
export const opensItem = (hash: string): boolean =>
	opensConnection(hash) || hash.startsWith("routines/");

/** Parsed result for `window.location.hash` navigation. */
export interface ResolvedHashRoute {
	page: HubPage;
	welcome: boolean;
	networkSetup: boolean;
	deviceId?: string;
	deviceSource: DeviceDetailSource;
}

/** Canonical human-readable labels keyed by route slug. */
export const PAGE_LABELS: Readonly<Record<HubPage, string>> = {
	overview: "Overview",
	routines: "Routines",
	devices: "Devices",
	network: "Network",
	containers: "Containers",
	services: "Services",
	smart: "Smart home",
	media: "Media",
	downloads: "Downloads",
	requests: "Requests",
	knowledge: "Knowledge",
	connections: "Connections",
	ai: "Hub AI",
	settings: "Account",
	admin: "Admin settings",
	more: "More",
};

/** Single source of truth for the seven primary navigation groups. */
export const PRIMARY_GROUPS: readonly PrimaryGroup[] = [
	{
		id: "overview",
		label: "Overview",
		defaultPage: "overview",
		pages: ["overview", "routines"],
	},
	{
		id: "infrastructure",
		label: "Infrastructure",
		defaultPage: "devices",
		pages: ["devices", "network", "containers", "services"],
	},
	{
		id: "smart",
		label: "Smart home",
		defaultPage: "smart",
		pages: ["smart"],
	},
	{
		id: "media",
		label: "Media",
		defaultPage: "media",
		pages: ["media", "downloads", "requests"],
	},
	{
		id: "knowledge",
		label: "Knowledge",
		defaultPage: "knowledge",
		pages: ["knowledge"],
	},
	{
		id: "connections",
		label: "Connections",
		defaultPage: "connections",
		pages: ["connections"],
	},
	{
		id: "ai",
		label: "Hub AI",
		defaultPage: "ai",
		pages: ["ai"],
	},
];

const ACCOUNT_PAGES: readonly AccountPage[] = ["settings", "admin"];
const MOBILE_MORE_PAGES = new Set<DesktopPage>([
	"routines",
	"devices",
	"containers",
	"services",
	"smart",
	"requests",
	"knowledge",
	"connections",
	"ai",
]);
const MOBILE_TAB_PAGES = new Set<DesktopPage>([
	"overview",
	"media",
	"downloads",
	"network",
]);

/** Canonical list of all 15 signed-in desktop routes, derived from groups and account views. */
export const DESKTOP_PAGES: readonly DesktopPage[] = [
	...PRIMARY_GROUPS.flatMap((group) => group.pages),
	...ACCOUNT_PAGES,
];

const PAGE_TO_GROUP = new Map<HubPage, PrimaryGroup>(
	PRIMARY_GROUPS.flatMap((group) =>
		group.pages.map((page) => [page, group] as const),
	),
);

/** Whether a route is exposed in navigation for the current role/workspace. */
export function canAccessPage(page: DesktopPage, access: NavAccess): boolean {
	if (page === "settings") return !access.sample && access.signedIn;
	if (page === "admin" || page === "connections")
		return !access.sample && access.signedIn && access.isAdmin;
	if (page === "ai")
		return access.sample || (access.signedIn && access.isAdmin);
	return true;
}

/** Primary rail groups visible to the current role/workspace. */
export function visiblePrimaryGroups(access: NavAccess): PrimaryGroup[] {
	const result: PrimaryGroup[] = [];
	for (const group of PRIMARY_GROUPS) {
		const pages = group.pages.filter((page) => canAccessPage(page, access));
		if (!pages.length) continue;
		result.push({
			...group,
			defaultPage: pages.includes(group.defaultPage)
				? group.defaultPage
				: pages[0],
			pages,
		});
	}
	return result;
}

/** Account and administration pages exposed in the accessible avatar menu. */
export function visibleAccountPages(access: NavAccess): AccountPage[] {
	return ACCOUNT_PAGES.filter((page) => canAccessPage(page, access));
}

/** All desktop routes accessible to the current role/workspace (for search). */
export function visibleDesktopPages(access: NavAccess): DesktopPage[] {
	return DESKTOP_PAGES.filter((page) => canAccessPage(page, access));
}

/** Resolve the owning primary group for a hub page, if any. */
export function groupForPage(page: HubPage): PrimaryGroup | undefined {
	return PAGE_TO_GROUP.get(page);
}

/**
 * Local subnavigation for the active page's group.
 * Returns `undefined` for single-view groups, account/admin views, and `more`.
 */
export function localSubnavForPage(
	page: HubPage,
	access: NavAccess,
): { group: PrimaryGroup; pages: DesktopPage[] } | undefined {
	const group = groupForPage(page);
	if (!group) return undefined;
	const pages = group.pages.filter((item) => canAccessPage(item, access));
	if (pages.length <= 1) return undefined;
	return { group, pages };
}

/**
 * The fixed mobile destinations from the Figma handoff.
 */
export function visibleMobileTabs(): MobileTab[] {
	return [
		{ id: "overview", label: "Home" },
		{ id: "media", label: "Media" },
		{ id: "downloads", label: "Queue" },
		{ id: "network", label: "Network" },
		{ id: "more", label: PAGE_LABELS.more },
	];
}

/**
 * Page shortcuts shown on the Figma More screen, filtered by workspace access.
 */
export function mobileMoreGroups(access: NavAccess): PrimaryGroup[] {
	const groups: PrimaryGroup[] = [];
	for (const group of visiblePrimaryGroups(access)) {
		const pages = group.pages.filter((page) => MOBILE_MORE_PAGES.has(page));
		const firstPage = pages[0];
		if (!firstPage) continue;
		groups.push({
			...group,
			defaultPage: pages.includes(group.defaultPage)
				? group.defaultPage
				: firstPage,
			pages,
		});
	}
	return groups;
}

/**
 * Resolve which mobile bottom tab should carry `aria-current="page"`.
 * Mirrors desktop group highlighting and avoids falsely lighting up More on account or restricted views.
 */
export function activeMobileTab(
	activePage: HubPage,
	access: NavAccess,
): HubPage | undefined {
	if (activePage === "more") return "more";
	if (activePage === "settings" || activePage === "admin") return undefined;
	if (!canAccessPage(activePage, access)) return undefined;
	if (MOBILE_TAB_PAGES.has(activePage as DesktopPage)) return activePage;
	return "more";
}

/** Where a phone's Back leads from a page that has no bottom tab of its own. */
export function mobileBackPage(
	activePage: HubPage,
	access: NavAccess,
): HubPage | undefined {
	if (activePage === "more") return undefined;
	if (activePage === "requests") return "media";
	// Account and Admin open from the avatar menu, on every page.
	if (activePage === "settings" || activePage === "admin") return "overview";
	return activeMobileTab(activePage, access) === "more" ? "more" : undefined;
}

/** Resolve legacy `#hash` routes, wizard deep links, and device detail hashes. */
export function resolveHashRoute(
	rawHash: string,
	access: Pick<NavAccess, "isAdmin" | "sample">,
): ResolvedHashRoute {
	const hash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
	const welcome = hash === "welcome" && access.isAdmin && !access.sample;
	const networkSetup =
		hash === "network-setup" && access.isAdmin && !access.sample;
	if (welcome || networkSetup) {
		return {
			page: welcome ? "overview" : "connections",
			welcome,
			networkSetup,
			deviceSource: "devices",
		};
	}
	const deviceRoute = parseDevicesHash(hash);
	if (deviceRoute.isDevices) {
		return {
			page: "devices",
			welcome: false,
			networkSetup: false,
			deviceId: deviceRoute.deviceId,
			deviceSource: deviceRoute.from ?? "devices",
		};
	}
	if (hash === "infrastructure") {
		return {
			page: "devices",
			welcome: false,
			networkSetup: false,
			deviceSource: "devices",
		};
	}
	const name = opensConnection(hash)
		? "connections"
		: hash.startsWith("routines/")
			? "routines"
			: hash;
	const matched = Object.hasOwn(PAGE_LABELS, name)
		? (name as HubPage)
		: ("overview" as HubPage);
	return {
		page: matched,
		welcome: false,
		networkSetup: false,
		deviceSource: "devices",
	};
}

const productPages: [RegExp, DesktopPage][] = [
	[
		/^(?:\w+ )?(?:plex|jellyfin|tautulli)(?: (?:\d+|4k|uhd|hd|anime|kids))*$/,
		"media",
	],
	[
		/^(?:\w+ )?(?:sonarr|radarr|lidarr|prowlarr|bazarr)(?: (?:\d+|4k|uhd|hd|anime|kids))*$/,
		"services",
	],
	[
		/^(?:\w+ )?(?:sabnzbd|qbittorrent|nzbget)(?: (?:\d+|4k|uhd|hd|anime|kids))*$/,
		"downloads",
	],
	[
		/^(?:\w+ )?(?:technitium|pi ?hole|adguard ?(?:home)?|caddy|npm|nginx proxy manager|traefik|tailscale)(?: (?:\d+|4k|uhd|hd|anime|kids))*$/,
		"network",
	],
	[
		/^(?:\w+ )?(?:seerr|overseerr|jellyseerr)(?: (?:\d+|4k|uhd|hd|anime|kids))*$/,
		"requests",
	],
	[/^(?:\w+ )?(?:home ?assistant)(?: (?:\d+|4k|uhd|hd|anime|kids))*$/, "smart"],
];

/**
 * Map a recorded service to its Figma Overview (screen 37) and Docker
 * (screens 29/40) destination page, or `undefined` to keep detail inspection.
 */
export function serviceNavigationPage(service: {
	id?: string;
	name: string;
	category?: string;
	container?: string;
}): DesktopPage | undefined {
	// The whole name says it, or a container's with its stack in front, and which one it is behind:
	// "Overseerr for Plex" and "caddy-wiki" are neither Plex nor Caddy.
	for (const name of [service.name, service.id, service.container]) {
		const words = `${name ?? ""}`
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, " ")
			.trim();
		const page = productPages.find(([products]) => products.test(words))?.[1];
		if (page) return page;
	}

	const category = service.category?.trim().toLowerCase();
	if (category === "media") return "media";
	if (category === "automation" || category === "media automation")
		return "services";
	if (category === "downloads" || category === "download") return "downloads";
	if (
		category === "dns" ||
		category === "proxy" ||
		category === "network" ||
		category === "mesh"
	)
		return "network";
	if (category === "requests" || category === "request") return "requests";
	if (category === "smart home" || category === "smart") return "smart";
	return undefined;
}
