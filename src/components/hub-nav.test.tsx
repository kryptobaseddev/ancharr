import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	HubAccountMenu,
	HubMobileTabs,
	HubMoreView,
	HubNavRail,
	HubSubnav,
	overviewSubtitle,
	resolveNavigationPanel,
} from "./hub";
import {
	type AccountPage,
	activeMobileTab,
	connectionHash,
	DESKTOP_PAGES,
	type DesktopPage,
	localSubnavForPage,
	mobileMoreGroups,
	type NavAccess,
	PRIMARY_GROUPS,
	resolveHashRoute,
	visibleAccountPages,
	visibleDesktopPages,
	visibleMobileTabs,
	visiblePrimaryGroups,
} from "./hub-navigation";

interface NavigationParityReport {
	primaryGroupCount: number;
	mobileTabCount: number;
	expectedPages: readonly DesktopPage[];
	desktopHops: Record<string, number>;
	mobileHops: Record<string, number>;
	maxDesktopHops: number;
	maxMobileHops: number;
	missingDesktopPages: readonly DesktopPage[];
	missingMobilePages: readonly DesktopPage[];
	unauthorizedExposedPages: readonly DesktopPage[];
	duplicateMorePages: readonly DesktopPage[];
}

function evaluateNavigationParity(access: NavAccess): NavigationParityReport {
	const expectedPages = visibleDesktopPages(access);
	const expectedSet = new Set<DesktopPage>(expectedPages);
	const primaryGroups = visiblePrimaryGroups(access);
	const accountPages = visibleAccountPages(access);
	const mobileTabs = visibleMobileTabs(access);
	const moreGroups = mobileMoreGroups(access);

	const desktopHops: Record<string, number> = {};
	const exposed = new Set<DesktopPage>();

	for (const group of primaryGroups) {
		for (const page of group.pages) {
			exposed.add(page);
			const hops = page === group.defaultPage ? 1 : 2;
			desktopHops[page] = Math.min(
				desktopHops[page] ?? Number.POSITIVE_INFINITY,
				hops,
			);
		}
	}
	for (const accountPage of accountPages) {
		exposed.add(accountPage);
		desktopHops[accountPage] = Math.min(
			desktopHops[accountPage] ?? Number.POSITIVE_INFINITY,
			2,
		);
	}

	const mobileHops: Record<string, number> = {};
	const tabCoveredPages = new Set<DesktopPage>();
	for (const tab of mobileTabs) {
		if (tab.id === "more") continue;
		const page = tab.id as DesktopPage;
		exposed.add(page);
		tabCoveredPages.add(page);
		mobileHops[page] = 1;
		const subnav = localSubnavForPage(page, access);
		if (subnav) {
			for (const sibling of subnav.pages) {
				exposed.add(sibling);
				tabCoveredPages.add(sibling);
				const hops = sibling === page ? 1 : 2;
				mobileHops[sibling] = Math.min(
					mobileHops[sibling] ?? Number.POSITIVE_INFINITY,
					hops,
				);
			}
		}
	}

	const seenMore = new Set<DesktopPage>();
	const duplicateMorePages: DesktopPage[] = [];
	const accountSet = new Set<AccountPage>(accountPages);
	for (const group of moreGroups) {
		const page = group.defaultPage;
		exposed.add(page);
		if (
			seenMore.has(page) ||
			tabCoveredPages.has(page) ||
			accountSet.has(page as AccountPage)
		) {
			duplicateMorePages.push(page);
		}
		seenMore.add(page);
		mobileHops[page] = Math.min(
			mobileHops[page] ?? Number.POSITIVE_INFINITY,
			2,
		);
	}
	for (const accountPage of accountPages) {
		exposed.add(accountPage);
		mobileHops[accountPage] = Math.min(
			mobileHops[accountPage] ?? Number.POSITIVE_INFINITY,
			2,
		);
	}

	const missingDesktopPages = expectedPages.filter(
		(page) => !(page in desktopHops),
	);
	const missingMobilePages = expectedPages.filter(
		(page) => !(page in mobileHops),
	);
	const unauthorizedExposedPages = [...exposed].filter(
		(page) => !expectedSet.has(page),
	);

	const desktopValues = Object.values(desktopHops);
	const mobileValues = Object.values(mobileHops);

	return {
		primaryGroupCount: primaryGroups.length,
		mobileTabCount: mobileTabs.length,
		expectedPages,
		desktopHops,
		mobileHops,
		maxDesktopHops: desktopValues.length ? Math.max(...desktopValues) : 0,
		maxMobileHops: mobileValues.length ? Math.max(...mobileValues) : 0,
		missingDesktopPages,
		missingMobilePages,
		unauthorizedExposedPages,
		duplicateMorePages,
	};
}

const adminAccess: NavAccess = { sample: false, signedIn: true, isAdmin: true };
const memberAccess: NavAccess = {
	sample: false,
	signedIn: true,
	isAdmin: false,
};
const sampleAnonAccess: NavAccess = {
	sample: true,
	signedIn: false,
	isAdmin: false,
};
const sampleSignedInAccess: NavAccess = {
	sample: true,
	signedIn: true,
	isAdmin: true,
};

describe("centralized navigation model and structured parity", () => {
	it("consolidates 15 admin destinations into 7 primary groups plus Account/Admin", () => {
		const groups = visiblePrimaryGroups(adminAccess);
		expect(DESKTOP_PAGES).toHaveLength(15);
		expect(PRIMARY_GROUPS).toHaveLength(7);
		expect(groups.map((g) => g.label)).toEqual([
			"Overview",
			"Infrastructure",
			"Smart home",
			"Media",
			"Knowledge",
			"Connections",
			"Hub AI",
		]);
		expect(groups.map((g) => g.pages)).toEqual([
			["overview", "routines"],
			["devices", "network", "containers", "services"],
			["smart"],
			["media", "downloads", "requests"],
			["knowledge"],
			["connections"],
			["ai"],
		]);
		expect(visibleAccountPages(adminAccess)).toEqual(["settings", "admin"]);
	});

	it("mirrors desktop on mobile with Home/Devices/Media/Hub AI/More for admin and no AI tab for member", () => {
		expect(visibleMobileTabs(adminAccess)).toEqual([
			{ id: "overview", label: "Home" },
			{ id: "devices", label: "Devices" },
			{ id: "media", label: "Media" },
			{ id: "ai", label: "Hub AI" },
			{ id: "more", label: "More" },
		]);
		expect(visibleMobileTabs(memberAccess)).toEqual([
			{ id: "overview", label: "Home" },
			{ id: "devices", label: "Devices" },
			{ id: "media", label: "Media" },
			{ id: "more", label: "More" },
		]);
		expect(visibleMobileTabs(sampleAnonAccess)).toEqual([
			{ id: "overview", label: "Home" },
			{ id: "devices", label: "Devices" },
			{ id: "media", label: "Media" },
			{ id: "ai", label: "Hub AI" },
			{ id: "more", label: "More" },
		]);

		// More contains only the remaining distinct primary groups with zero duplicates.
		expect(mobileMoreGroups(adminAccess).map((g) => g.id)).toEqual([
			"smart",
			"knowledge",
			"connections",
		]);
		expect(mobileMoreGroups(memberAccess).map((g) => g.id)).toEqual([
			"smart",
			"knowledge",
		]);
		expect(mobileMoreGroups(sampleAnonAccess).map((g) => g.id)).toEqual([
			"smart",
			"knowledge",
		]);
	});

	it("verifies <= 2 choice reachability, zero unauthorized exposure, and zero More duplicates across roles", () => {
		const cases: {
			name: string;
			access: NavAccess;
			expectedGroups: number;
			expectedMobileTabs: number;
			expectedPages: number;
			forbidden: string[];
		}[] = [
			{
				name: "signed-in admin",
				access: adminAccess,
				expectedGroups: 7,
				expectedMobileTabs: 5,
				expectedPages: 15,
				forbidden: [],
			},
			{
				name: "signed-in member",
				access: memberAccess,
				expectedGroups: 5,
				expectedMobileTabs: 4,
				expectedPages: 12,
				forbidden: ["connections", "ai", "admin"],
			},
			{
				name: "sample signed-out",
				access: sampleAnonAccess,
				expectedGroups: 6,
				expectedMobileTabs: 5,
				expectedPages: 12,
				forbidden: ["connections", "settings", "admin"],
			},
			{
				name: "sample signed-in",
				access: sampleSignedInAccess,
				expectedGroups: 6,
				expectedMobileTabs: 5,
				expectedPages: 12,
				forbidden: ["connections", "settings", "admin"],
			},
		];

		for (const testCase of cases) {
			const parity = evaluateNavigationParity(testCase.access);
			expect(parity.primaryGroupCount, testCase.name).toBe(
				testCase.expectedGroups,
			);
			expect(parity.primaryGroupCount, testCase.name).toBeLessThanOrEqual(7);
			expect(parity.mobileTabCount, testCase.name).toBe(
				testCase.expectedMobileTabs,
			);
			expect(parity.mobileTabCount, testCase.name).toBeLessThanOrEqual(5);
			expect(parity.expectedPages, testCase.name).toHaveLength(
				testCase.expectedPages,
			);
			expect(parity.maxDesktopHops, testCase.name).toBeLessThanOrEqual(2);
			expect(parity.maxMobileHops, testCase.name).toBeLessThanOrEqual(2);
			expect(parity.missingDesktopPages, testCase.name).toEqual([]);
			expect(parity.missingMobilePages, testCase.name).toEqual([]);
			expect(parity.unauthorizedExposedPages, testCase.name).toEqual([]);
			expect(parity.duplicateMorePages, testCase.name).toEqual([]);
			for (const page of testCase.forbidden) {
				expect(
					parity.desktopHops[page],
					`${testCase.name}:${page}`,
				).toBeUndefined();
				expect(
					parity.mobileHops[page],
					`${testCase.name}:${page}`,
				).toBeUndefined();
			}
		}
	});

	it("keeps Routines, Infrastructure (incl Network), and Media (incl Downloads and Requests) reachable via segments in <= 2 choices", () => {
		const parity = evaluateNavigationParity(adminAccess);
		expect(parity.mobileHops).toMatchObject({
			overview: 1,
			routines: 2,
			devices: 1,
			network: 2,
			containers: 2,
			services: 2,
			media: 1,
			downloads: 2,
			requests: 2,
			ai: 1,
			smart: 2,
			knowledge: 2,
			connections: 2,
			settings: 2,
			admin: 2,
		});

		expect(localSubnavForPage("overview", adminAccess)?.pages).toEqual([
			"overview",
			"routines",
		]);
		expect(localSubnavForPage("routines", memberAccess)?.pages).toEqual([
			"overview",
			"routines",
		]);
		expect(localSubnavForPage("devices", adminAccess)?.pages).toEqual([
			"devices",
			"network",
			"containers",
			"services",
		]);
		expect(localSubnavForPage("network", memberAccess)?.pages).toEqual([
			"devices",
			"network",
			"containers",
			"services",
		]);
		expect(localSubnavForPage("media", adminAccess)?.pages).toEqual([
			"media",
			"downloads",
			"requests",
		]);
		expect(localSubnavForPage("downloads", memberAccess)?.pages).toEqual([
			"media",
			"downloads",
			"requests",
		]);
		expect(localSubnavForPage("requests", adminAccess)?.pages).toEqual([
			"media",
			"downloads",
			"requests",
		]);

		for (const single of [
			"smart",
			"knowledge",
			"connections",
			"ai",
			"settings",
			"admin",
			"more",
		] as const) {
			expect(localSubnavForPage(single, adminAccess)).toBeUndefined();
		}
	});

	it("highlights the owning mobile tab for subnav pages and never highlights More for restricted or account pages", () => {
		expect(activeMobileTab("overview", adminAccess)).toBe("overview");
		expect(activeMobileTab("routines", adminAccess)).toBe("overview");
		expect(activeMobileTab("devices", adminAccess)).toBe("devices");
		expect(activeMobileTab("network", adminAccess)).toBe("devices");
		expect(activeMobileTab("containers", adminAccess)).toBe("devices");
		expect(activeMobileTab("services", adminAccess)).toBe("devices");
		expect(activeMobileTab("media", adminAccess)).toBe("media");
		expect(activeMobileTab("downloads", adminAccess)).toBe("media");
		expect(activeMobileTab("requests", adminAccess)).toBe("media");
		expect(activeMobileTab("ai", adminAccess)).toBe("ai");
		expect(activeMobileTab("smart", adminAccess)).toBe("more");
		expect(activeMobileTab("knowledge", adminAccess)).toBe("more");
		expect(activeMobileTab("connections", adminAccess)).toBe("more");
		expect(activeMobileTab("more", adminAccess)).toBe("more");
		expect(activeMobileTab("settings", adminAccess)).toBeUndefined();
		expect(activeMobileTab("admin", adminAccess)).toBeUndefined();

		// Hidden-hash visits by non-admin members do not falsely highlight a bottom tab.
		expect(activeMobileTab("ai", memberAccess)).toBeUndefined();
		expect(activeMobileTab("connections", memberAccess)).toBeUndefined();
		expect(activeMobileTab("admin", memberAccess)).toBeUndefined();
	});

	it("preserves every legacy #hash route, hidden access-denied route, device detail return source, and wizard deep link", () => {
		for (const page of [...DESKTOP_PAGES, "more"] as const) {
			const resolved = resolveHashRoute(`#${page}`, {
				isAdmin: true,
				sample: false,
			});
			expect(resolved.page).toBe(page);
			expect(resolved.welcome).toBe(false);
			expect(resolved.networkSetup).toBe(false);
		}

		// Hidden hashes stay addressable so Workspace renders explicit access-denied / sample guards.
		expect(
			resolveHashRoute("#ai", { isAdmin: false, sample: false }).page,
		).toBe("ai");
		expect(
			resolveHashRoute("#connections", { isAdmin: false, sample: false }).page,
		).toBe("connections");
		expect(
			resolveHashRoute("#admin", { isAdmin: false, sample: false }).page,
		).toBe("admin");
		expect(
			resolveHashRoute("#connections", { isAdmin: true, sample: true }).page,
		).toBe("connections");

		expect(
			resolveHashRoute(`#${connectionHash("dns/1")}`, {
				isAdmin: true,
				sample: false,
			}).page,
		).toBe("connections");

		expect(
			resolveHashRoute("#infrastructure", { isAdmin: true, sample: false })
				.page,
		).toBe("devices");

		expect(
			resolveHashRoute("#devices/nas-01?from=network", {
				isAdmin: true,
				sample: false,
			}),
		).toEqual({
			page: "devices",
			welcome: false,
			networkSetup: false,
			deviceId: "nas-01",
			deviceSource: "network",
		});

		expect(
			resolveHashRoute("#welcome", { isAdmin: true, sample: false }),
		).toEqual({
			page: "overview",
			welcome: true,
			networkSetup: false,
			deviceSource: "devices",
		});
		expect(
			resolveHashRoute("#welcome", { isAdmin: false, sample: false }).welcome,
		).toBe(false);
		expect(
			resolveHashRoute("#welcome", { isAdmin: true, sample: true }).welcome,
		).toBe(false);

		expect(
			resolveHashRoute("#network-setup", { isAdmin: true, sample: false }),
		).toEqual({
			page: "connections",
			welcome: false,
			networkSetup: true,
			deviceSource: "devices",
		});
		expect(
			resolveHashRoute("#network-setup", { isAdmin: false, sample: false })
				.networkSetup,
		).toBe(false);
	});

	it.each([
		["empty hash", ""],
		["bare hash", "#"],
		["unknown slug", "#unknown-route"],
		["inherited toString", "#toString"],
		["inherited constructor", "#constructor"],
		["inherited __proto__", "#__proto__"],
		["inherited valueOf", "#valueOf"],
		["inherited hasOwnProperty", "#hasOwnProperty"],
		["inherited isPrototypeOf", "#isPrototypeOf"],
		["inherited propertyIsEnumerable", "#propertyIsEnumerable"],
		["inherited toLocaleString", "#toLocaleString"],
		["prototype key", "#prototype"],
	])("falls back safely to Overview for %s (%s) using own properties", (_label, rawHash) => {
		const resolved = resolveHashRoute(rawHash, {
			isAdmin: true,
			sample: false,
		});
		expect(resolved).toEqual({
			page: "overview",
			welcome: false,
			networkSetup: false,
			deviceSource: "devices",
		});
	});
});

describe("HubNavRail, HubSubnav, HubAccountMenu, HubMobileTabs, and HubMoreView", () => {
	const noop = () => undefined;

	it("renders seven primary destinations, highlights active group, and exposes avatar menu in compact rail mode", () => {
		const groups = visiblePrimaryGroups(adminAccess);
		const html = renderToStaticMarkup(
			<HubNavRail
				groups={groups}
				accountPages={visibleAccountPages(adminAccess)}
				activePage="network"
				compact
				sample={false}
				signedIn
				owner="Ada Lovelace"
				onNavigate={noop}
				onToggle={noop}
				onWorkspaceAction={noop}
			/>,
		);

		expect(html).toContain('id="hub-nav-rail"');
		expect(html).toContain('data-compact="true"');
		expect(html).toContain('aria-label="Ancharr — Overview"');
		expect(html).toContain('src="/brand/ancharr-mark-inverse.svg"');
		expect(html).toContain('src="/brand/ancharr-logo-inverse.svg"');
		expect(html).toContain('aria-controls="hub-nav-rail"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain('aria-label="Expand navigation"');
		expect(html).toContain('aria-label="Home lab"');

		expect(html.match(/data-group="/g)).toHaveLength(7);
		expect(html).toContain(
			'data-group="infrastructure" aria-current="page" aria-label="Infrastructure"',
		);
		expect(html).toContain('aria-label="Overview"');
		expect(html).toContain('aria-label="Smart home"');
		expect(html).toContain('aria-label="Media"');
		expect(html).toContain('aria-label="Knowledge"');
		expect(html).toContain('aria-label="Connections"');
		expect(html).toContain('aria-label="Hub AI"');
		expect(html).not.toContain('aria-label="Containers"');
		expect(html).not.toContain('aria-label="Admin settings"');

		expect(html).toContain('class="hub-rail-footer"');
		expect(html).toContain('aria-haspopup="menu"');
		expect(html).toContain(
			'aria-label="Ada Lovelace — Account and admin menu"',
		);
		expect(html).toContain(">AD<");
	});

	it("does not falsely highlight a primary group on Account or Admin pages and marks avatar active", () => {
		const html = renderToStaticMarkup(
			<HubNavRail
				groups={visiblePrimaryGroups(adminAccess)}
				accountPages={visibleAccountPages(adminAccess)}
				activePage="admin"
				compact={false}
				sample={false}
				signedIn
				owner="Ada Lovelace"
				onNavigate={noop}
				onToggle={noop}
				onWorkspaceAction={noop}
			/>,
		);

		expect(html).not.toContain('aria-current="page"');
		expect(html).toContain('data-active="true"');
	});

	it("marks the toggle expanded, sets overlay attributes, and exposes sample workspace actions", () => {
		const html = renderToStaticMarkup(
			<HubNavRail
				groups={visiblePrimaryGroups(sampleAnonAccess)}
				accountPages={visibleAccountPages(sampleAnonAccess)}
				activePage="overview"
				compact={false}
				overlay
				sample
				signedIn={false}
				owner="Owner"
				onNavigate={noop}
				onToggle={noop}
				onWorkspaceAction={noop}
			/>,
		);

		expect(html).toContain('data-compact="false"');
		expect(html).toContain('data-overlay="true"');
		expect(html).toContain('aria-expanded="true"');
		expect(html).toContain('aria-label="Collapse navigation"');
		expect(html).toContain('aria-label="Sign in — Owner access"');
		expect(html.match(/data-group="/g)).toHaveLength(6);
	});

	it("renders only the active group's local subnavigation with genuine aria-current", () => {
		const subnav = localSubnavForPage("containers", adminAccess);
		expect(subnav).toBeDefined();
		if (!subnav) return;

		const html = renderToStaticMarkup(
			<HubSubnav
				group={subnav.group}
				pages={subnav.pages}
				activePage="containers"
				onNavigate={noop}
			/>,
		);

		expect(html).toContain('class="hub-subnav"');
		expect(html).toContain('aria-label="Infrastructure views"');
		expect(html).toContain(">Devices<");
		expect(html).toContain(">Network<");
		expect(html).toContain('aria-current="page">Containers<');
		expect(html).toContain(">Services<");
		expect(html).not.toContain(">Routines<");
		expect(html).not.toContain(">Downloads<");
	});

	it("exposes accessible mobile toolbar avatar menu with role-specific label and active state", () => {
		const adminHtml = renderToStaticMarkup(
			<HubAccountMenu
				owner="Ada Lovelace"
				accountPages={visibleAccountPages(adminAccess)}
				activePage="settings"
				placement="toolbar"
				onNavigate={noop}
			/>,
		);
		expect(adminHtml).toContain("hub-avatar-trigger md:hidden");
		expect(adminHtml).toContain('aria-haspopup="menu"');
		expect(adminHtml).toContain(
			'aria-label="Ada Lovelace — Account and admin menu"',
		);
		expect(adminHtml).toContain('data-active="true"');
		expect(adminHtml).toContain(">AD<");

		const memberHtml = renderToStaticMarkup(
			<HubAccountMenu
				owner="Grace Hopper"
				accountPages={visibleAccountPages(memberAccess)}
				activePage="overview"
				placement="toolbar"
				onNavigate={noop}
			/>,
		);
		expect(memberHtml).toContain('aria-label="Grace Hopper — Account menu"');
		expect(memberHtml).not.toContain('data-active="true"');
	});

	it("renders admin mobile tabs with Hub AI and member mobile tabs without Hub AI", () => {
		const adminHtml = renderToStaticMarkup(
			<HubMobileTabs
				tabs={visibleMobileTabs(adminAccess)}
				activeTab={activeMobileTab("network", adminAccess)}
				onNavigate={noop}
			/>,
		);
		expect(adminHtml).toContain('class="hub-tabs"');
		expect(adminHtml).toContain('aria-label="Main tabs"');
		expect(adminHtml).toContain(">Home<");
		expect(adminHtml).toContain('aria-current="page"');
		expect(adminHtml).toContain(">Devices<");
		expect(adminHtml).toContain(">Media<");
		expect(adminHtml).toContain(">Hub AI<");
		expect(adminHtml).toContain(">More<");
		expect(adminHtml.match(/<button/g)).toHaveLength(5);

		const memberHtml = renderToStaticMarkup(
			<HubMobileTabs
				tabs={visibleMobileTabs(memberAccess)}
				activeTab={activeMobileTab("downloads", memberAccess)}
				onNavigate={noop}
			/>,
		);
		expect(memberHtml).toContain(">Home<");
		expect(memberHtml).toContain(">Devices<");
		expect(memberHtml).toContain(">Media<");
		expect(memberHtml).toContain(">More<");
		expect(memberHtml).not.toContain(">Hub AI<");
		expect(memberHtml.match(/<button/g)).toHaveLength(4);

		const accountHtml = renderToStaticMarkup(
			<HubMobileTabs
				tabs={visibleMobileTabs(adminAccess)}
				activeTab={activeMobileTab("settings", adminAccess)}
				onNavigate={noop}
			/>,
		);
		expect(accountHtml).not.toContain('aria-current="page"');
	});

	it("renders only the remaining distinct group links in mobile More with zero duplicates", () => {
		const adminHtml = renderToStaticMarkup(
			<HubMoreView groups={mobileMoreGroups(adminAccess)} onNavigate={noop} />,
		);
		expect(adminHtml).toContain('class="hub-more-groups"');
		expect(adminHtml).toContain(">Smart home<");
		expect(adminHtml).toContain(">Knowledge<");
		expect(adminHtml).toContain(">Connections<");
		expect(adminHtml).toContain("break-words");
		expect(adminHtml).not.toContain("truncate");
		expect(adminHtml.match(/<button/g)).toHaveLength(3);
		for (const excluded of [
			">Overview<",
			">Routines<",
			">Devices<",
			">Network<",
			">Containers<",
			">Services<",
			">Media<",
			">Downloads<",
			">Requests<",
			">Hub AI<",
			">Account<",
			">Admin settings<",
		]) {
			expect(adminHtml).not.toContain(excluded);
		}

		const memberHtml = renderToStaticMarkup(
			<HubMoreView groups={mobileMoreGroups(memberAccess)} onNavigate={noop} />,
		);
		expect(memberHtml).toContain(">Smart home<");
		expect(memberHtml).toContain(">Knowledge<");
		expect(memberHtml).not.toContain(">Connections<");
		expect(memberHtml).not.toContain(">Hub AI<");
		expect(memberHtml.match(/<button/g)).toHaveLength(2);
	});
});

describe("adaptive shell CSS contracts", () => {
	const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

	it("defines compact rail, local subnav wrapping, avatar menu, auto-column mobile tabs, 540h density, and zero overflow rules", () => {
		expect(css).toContain("overflow-x: clip;");
		expect(css).toContain("grid-template-columns: 72px minmax(0, 1fr)");
		expect(css).toContain(
			"@media (min-width: 768px) and (max-width: 1023.98px)",
		);
		expect(css).toContain('.anchor-hub[data-tablet-nav="collapsed"]');
		expect(css).toContain('.anchor-hub[data-tablet-nav="expanded"] .hub-rail');
		expect(css).toContain('.anchor-hub[data-desktop-nav="collapsed"]');
		expect(css).toContain("@media (min-width: 768px) and (max-height: 600px)");
		expect(css).toContain("min-height: 0;");
		expect(css).toContain("overflow-y: auto;");
		expect(css).toContain(".hub-rail-footer");
		expect(css).toContain(".hub-tooltip");
		expect(css).toContain(".hub-tabs");
		expect(css).toContain("grid-auto-flow: column;");
		expect(css).toContain(".hub-subnav");
		expect(css).toContain("flex-wrap: wrap;");
		expect(css).toContain(".hub-menu-content");
		expect(css).toContain(".hub-avatar-trigger");
		expect(css).toContain(".hub-more-groups");
		expect(css).toContain(".hub-empty-workspace");
	});
});

describe("overview counts and Add devices panel handoff", () => {
	it("uses singular and plural nouns for overview counts", () => {
		expect(
			overviewSubtitle({
				sample: false,
				hosts: 1,
				services: 1,
				facts: 1,
				containers: 0,
			}),
		).toBe("1 device　·　1 service　·　1 fact");
		expect(
			overviewSubtitle({
				sample: false,
				hosts: 0,
				services: 2,
				facts: 3,
				containers: 0,
			}),
		).toBe("0 devices　·　2 services　·　3 facts");
		expect(
			overviewSubtitle({
				sample: true,
				hosts: 1,
				services: 1,
				facts: 1,
				containers: 1,
			}),
		).toContain("1 container");
	});

	it("keeps a pending Add device panel only when hashchange lands on its target route", () => {
		expect(
			resolveNavigationPanel("devices", { hash: "devices", panel: "add" }),
		).toBe("add");
		expect(
			resolveNavigationPanel("network", { hash: "devices", panel: "add" }),
		).toBeUndefined();
		expect(resolveNavigationPanel("devices", undefined)).toBeUndefined();
	});
});
