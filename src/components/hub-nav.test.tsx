import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	HubAccountMenu,
	HubMobileTabs,
	HubMoreView,
	HubNavRail,
	HubSubnav,
	overviewSubtitle,
	resolveNavigationPanel,
	Workspace,
} from "./hub";
import { HubAssistantBar } from "./hub-assistant";
import { sampleArchive } from "./hub-data";
import { Queue } from "./hub-media";
import {
	type AccountPage,
	activeMobileTab,
	canAccessPage,
	checkupHash,
	connectionHash,
	DESKTOP_PAGES,
	type DesktopPage,
	localSubnavForPage,
	mobileBackPage,
	mobileMoreGroups,
	type NavAccess,
	PRIMARY_GROUPS,
	parseDeviceDetailSource,
	resolveHashRoute,
	resolveHubLocation,
	serviceNavigationPage,
	visibleAccountPages,
	visibleDesktopPages,
	visibleMobileTabs,
	visiblePrimaryGroups,
} from "./hub-navigation";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	vi.unstubAllGlobals();
});

function mount(node: ReactElement): ReactTestRenderer {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(node);
	});
	if (!tree) throw new Error("Test component did not mount");
	mounted.push(tree);
	return tree;
}

function findButton(tree: ReactTestRenderer, label: string) {
	return tree.root
		.findAllByType("button")
		.find(
			(candidate) =>
				candidate.props["aria-label"] === label ||
				candidate.findAll((node) =>
					node.children.some(
						(child) => typeof child === "string" && child.trim() === label,
					),
				).length > 0,
		);
}

function clickButton(tree: ReactTestRenderer, label: string) {
	const button = findButton(tree, label);
	if (!button) throw new Error(`Missing ${label} button`);
	act(() => button.props.onClick());
}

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
	const mobileTabs = visibleMobileTabs();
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
		// The tab's page shows the other views of its group on phones too.
		for (const view of localSubnavForPage(page, access)?.pages ?? []) {
			exposed.add(view);
			tabCoveredPages.add(view);
			mobileHops[view] = Math.min(mobileHops[view] ?? 2, 2);
		}
	}

	const seenMore = new Set<DesktopPage>();
	const duplicateMorePages: DesktopPage[] = [];
	const accountSet = new Set<AccountPage>(accountPages);
	for (const group of moreGroups) {
		for (const page of group.pages) {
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
	it("consolidates 16 admin destinations into 9 primary groups plus Account/Admin", () => {
		const groups = visiblePrimaryGroups(adminAccess);
		expect(DESKTOP_PAGES).toHaveLength(16);
		expect(PRIMARY_GROUPS).toHaveLength(9);
		expect(groups.map((g) => g.label)).toEqual([
			"Overview",
			"Systems",
			"Smart home",
			"Media",
			"Routines",
			"Knowledge",
			"Review",
			"Connections",
			"Hub AI",
		]);
		expect(groups.map((g) => g.pages)).toEqual([
			["overview"],
			["devices", "network", "containers", "services"],
			["smart"],
			["media", "downloads", "requests"],
			["routines"],
			["knowledge"],
			["review"],
			["connections"],
			["ai"],
		]);
		expect(visibleAccountPages(adminAccess)).toEqual(["settings", "admin"]);
	});

	it("gives every role the same five tabs and lists the other groups under More", () => {
		expect(visibleMobileTabs()).toEqual([
			{ id: "overview", label: "Home" },
			{ id: "devices", label: "Systems" },
			{ id: "media", label: "Media" },
			{ id: "routines", label: "Routines" },
			{ id: "more", label: "More" },
		]);
		const more = (access: NavAccess) =>
			mobileMoreGroups(access).map((group) => group.id);
		expect(more(adminAccess)).toEqual([
			"smart",
			"knowledge",
			"review",
			"connections",
			"ai",
		]);
		expect(more(memberAccess)).toEqual(["smart", "knowledge", "review"]);
		expect(more(sampleAnonAccess)).toEqual([
			"smart",
			"knowledge",
			"review",
			"ai",
		]);
		expect(canAccessPage("admin", adminAccess)).toBe(true);
		expect(canAccessPage("admin", memberAccess)).toBe(false);
		expect(canAccessPage("admin", sampleAnonAccess)).toBe(false);
		expect(canAccessPage("admin", sampleSignedInAccess)).toBe(false);
		expect(canAccessPage("requests", adminAccess)).toBe(true);
		expect(canAccessPage("requests", memberAccess)).toBe(true);
		expect(canAccessPage("requests", sampleAnonAccess)).toBe(true);
		expect(canAccessPage("requests", sampleSignedInAccess)).toBe(true);
	});

	it("verifies <= 2 choice reachability, 1-hop desktop Routines and Review, zero unauthorized exposure, and zero More duplicates across roles", () => {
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
				expectedGroups: 9,
				expectedMobileTabs: 5,
				expectedPages: 16,
				forbidden: [],
			},
			{
				name: "signed-in member",
				access: memberAccess,
				expectedGroups: 7,
				expectedMobileTabs: 5,
				expectedPages: 13,
				forbidden: ["connections", "ai", "admin"],
			},
			{
				name: "sample signed-out",
				access: sampleAnonAccess,
				expectedGroups: 8,
				expectedMobileTabs: 5,
				expectedPages: 13,
				forbidden: ["connections", "settings", "admin"],
			},
			{
				name: "sample signed-in",
				access: sampleSignedInAccess,
				expectedGroups: 8,
				expectedMobileTabs: 5,
				expectedPages: 13,
				forbidden: ["connections", "settings", "admin"],
			},
		];

		for (const testCase of cases) {
			const parity = evaluateNavigationParity(testCase.access);
			expect(parity.primaryGroupCount, testCase.name).toBe(
				testCase.expectedGroups,
			);
			expect(parity.primaryGroupCount, testCase.name).toBeLessThanOrEqual(9);
			expect(parity.desktopHops.routines, testCase.name).toBe(1);
			expect(parity.desktopHops.review, testCase.name).toBe(1);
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

	it("keeps fixed mobile destinations reachable in <= 2 choices", () => {
		const parity = evaluateNavigationParity(adminAccess);
		expect(parity.mobileHops).toEqual({
			overview: 1,
			routines: 1,
			devices: 1,
			network: 2,
			containers: 2,
			services: 2,
			media: 1,
			downloads: 2,
			requests: 2,
			knowledge: 2,
			review: 2,
			ai: 2,
			smart: 2,
			connections: 2,
			settings: 2,
			admin: 2,
		});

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
			"overview",
			"routines",
			"smart",
			"knowledge",
			"review",
			"connections",
			"ai",
			"settings",
			"admin",
			"more",
		] as const) {
			expect(localSubnavForPage(single, adminAccess)).toBeUndefined();
		}
	});

	it("highlights the tab of the page's group, and More for every page it lists", () => {
		for (const [page, tab] of [
			["overview", "overview"],
			["devices", "devices"],
			["network", "devices"],
			["containers", "devices"],
			["services", "devices"],
			["media", "media"],
			["downloads", "media"],
			["requests", "media"],
			["routines", "routines"],
			["smart", "more"],
			["knowledge", "more"],
			["review", "more"],
			["connections", "more"],
			["ai", "more"],
			["settings", "more"],
			["admin", "more"],
			["more", "more"],
		] as const)
			expect(activeMobileTab(page, adminAccess), page).toBe(tab);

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
			resolveHashRoute(`#${checkupHash("c/1")}`, {
				isAdmin: true,
				sample: false,
			}).page,
		).toBe("review");
		// Links saved before the Review page existed.
		expect(
			resolveHashRoute("#routines/c1", { isAdmin: true, sample: false }).page,
		).toBe("review");
		expect(
			resolveHashRoute("#routines", { isAdmin: true, sample: false }).page,
		).toBe("routines");

		for (const [name, page] of [
			["infrastructure", "devices"],
			["systems", "devices"],
			["services", "services"],
			["apps", "services"],
			["downloads", "downloads"],
		] as const)
			expect(
				resolveHashRoute(`#${name}`, { isAdmin: true, sample: false }).page,
				name,
			).toBe(page);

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

	it("renders nine primary destinations, search and notifications, highlights active group, and exposes avatar menu in compact rail mode", () => {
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
				onNotifications={noop}
				onSearch={noop}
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

		expect(html.match(/data-group="/g)).toHaveLength(9);
		expect(html).toContain('aria-label="Search dashboard"');
		expect(html).toContain('aria-label="Notifications"');
		expect(html).toContain('aria-label="Review"');
		expect(html).toContain(
			'data-group="systems" aria-current="page" aria-label="Systems"',
		);
		expect(html).toContain('aria-label="Overview"');
		expect(html).toContain('data-group="routines"');
		expect(html).toContain('aria-label="Routines"');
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
				onNotifications={noop}
				onSearch={noop}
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
				onNotifications={noop}
				onSearch={noop}
				onToggle={noop}
				onWorkspaceAction={noop}
			/>,
		);

		expect(html).toContain('data-compact="false"');
		expect(html).toContain('data-overlay="true"');
		expect(html).toContain('aria-expanded="true"');
		expect(html).toContain('aria-label="Collapse navigation"');
		expect(html).toContain('aria-label="Sign in — Owner access"');
		expect(html.match(/data-group="/g)).toHaveLength(8);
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
		expect(html).toContain('aria-label="Systems views"');
		for (const label of ["Devices", "Network", "Containers", "Apps"])
			expect(html).toMatch(new RegExp(`</svg><span>${label}</span>`));
		expect(html.match(/aria-current="page"/g)).toHaveLength(1);
		expect(html).toMatch(/aria-current="page">.*?<span>Containers</);
		expect(html).not.toContain("Routines");
		expect(html).not.toContain("Downloads");
	});

	it("names the account menu after what the role finds in it", () => {
		const html = renderToStaticMarkup(
			<HubAccountMenu
				owner="Grace Hopper"
				accountPages={visibleAccountPages(memberAccess)}
				activePage="overview"
				onNavigate={noop}
			/>,
		);
		expect(html).toContain('aria-label="Grace Hopper — Account menu"');
		expect(html).not.toContain('data-active="true"');
	});

	it("shows an icon and a short label on each of the five phone tabs", () => {
		const html = renderToStaticMarkup(
			<HubMobileTabs
				tabs={visibleMobileTabs()}
				activeTab={activeMobileTab("network", memberAccess)}
				onNavigate={noop}
			/>,
		);
		expect(html).toContain('class="hub-tabs"');
		expect(html).toContain('aria-label="Main tabs"');
		expect(html.match(/<button/g)).toHaveLength(5);
		for (const label of ["Home", "Systems", "Media", "Routines", "More"])
			expect(html).toContain(`</svg>${label}</button>`);
		expect(html.match(/aria-current="page"/g)).toHaveLength(1);
		expect(html).toMatch(/aria-current="page">.*?Systems</);
	});

	it("navigates each of the five mobile tabs to its native route", () => {
		const navigated: string[] = [];
		const tree = mount(
			<HubMobileTabs
				tabs={visibleMobileTabs()}
				onNavigate={(page) => navigated.push(page)}
			/>,
		);
		const destinations = [
			["Home", "overview"],
			["Systems", "devices"],
			["Media", "media"],
			["Routines", "routines"],
			["More", "more"],
		] as const;
		for (const [label, page] of destinations) {
			clickButton(tree, label);
			expect(navigated.at(-1)).toBe(page);
		}
		expect(navigated).toEqual(destinations.map(([, page]) => page));
	});

	it("opens every page, search and notifications from More, for every role", () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const member = [
			["Smart home", "smart"],
			["Knowledge", "knowledge"],
			["Review", "review"],
		];
		const ai = ["Hub AI and MCP", "ai"];
		for (const [access, destinations] of [
			[
				adminAccess,
				[
					...member,
					["Connections", "connections"],
					ai,
					["Account", "settings"],
					["Admin settings", "admin"],
				],
			],
			[memberAccess, [...member, ["Account", "settings"]]],
			[sampleAnonAccess, [...member, ai]],
			[sampleSignedInAccess, [...member, ai]],
		] as const) {
			const opened: string[] = [];
			const tree = mount(
				<HubMoreView
					groups={mobileMoreGroups(access)}
					accountPages={visibleAccountPages(access)}
					onNavigate={(page) => opened.push(page)}
					onNotifications={() => opened.push("notifications")}
					onSearch={() => opened.push("search")}
				/>,
			);
			for (const [label] of destinations) clickButton(tree, label);
			clickButton(tree, "Notifications");
			clickButton(tree, "Search dashboard");
			expect(opened).toEqual([
				...destinations.map(([, page]) => page),
				"notifications",
				"search",
			]);
			// Nothing else is listed: no page a role may not open, and none a tab already has.
			expect(tree.root.findAllByType("button")).toHaveLength(
				destinations.length + 2,
			);
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("shows a known state under a More row and the fixed text otherwise", () => {
		const html = renderToStaticMarkup(
			<HubMoreView
				groups={mobileMoreGroups(adminAccess)}
				accountPages={[]}
				status={{ connections: "2 connections · 1 failed" }}
				onNavigate={noop}
				onNotifications={noop}
				onSearch={noop}
			/>,
		);
		expect(html).toContain("2 connections · 1 failed");
		expect(html).not.toContain("DNS, proxy and telemetry");
		expect(html).toContain("Home Assistant devices and scenes");
	});

	it("offers the setup guide under More, and says when it could not open", () => {
		const html = renderToStaticMarkup(
			<HubMoreView
				groups={mobileMoreGroups(adminAccess)}
				accountPages={visibleAccountPages(adminAccess)}
				onNavigate={noop}
				onNotifications={noop}
				onSearch={noop}
				onRestartSetupDemo={noop}
				setupActionLabel="Open setup guide"
				setupBusy
				setupError
			/>,
		);
		expect(html).toContain(">Manage Ancharr<");
		expect(html).toContain(">Open setup guide<");
		expect(html).toContain('disabled=""');
		expect(html).toContain('role="alert"');
		expect(html).toContain("Could not reopen setup");
		expect(html).toContain("break-words");
		expect(html).not.toContain("truncate");
	});

	it("leads from the download queue to the requests that wait", () => {
		const queueHtml = renderToStaticMarkup(
			<Queue
				paused={[]}
				toggle={noop}
				review={noop}
				approved={false}
				inspect={noop}
			/>,
		);
		expect(queueHtml).toContain(">Review requests<");
	});
});

describe("sample setup demo restart", () => {
	type WorkspaceProps = Parameters<typeof Workspace>[0];
	const now = new Date("2026-01-01T00:00:00Z");
	const sampleSession: WorkspaceProps["session"] = {
		session: {
			id: "sample-session",
			token: "sample-session-token",
			userId: "sample-user",
			expiresAt: new Date("2030-01-01T00:00:00Z"),
			createdAt: now,
			updatedAt: now,
		},
		user: {
			id: "sample-user",
			name: "Sample Owner",
			email: "owner@example.test",
			emailVerified: true,
			image: null,
			role: "admin",
			isAnonymous: false,
			banned: false,
			banReason: null,
			banExpires: null,
			twoFactorEnabled: false,
			createdAt: now,
			updatedAt: now,
		},
		access: { canManageUsers: true },
	};

	async function mountSample(
		session?: WorkspaceProps["session"],
		initialEntry = "/",
	) {
		let hash = initialEntry.match(/#.*$/)?.[0] ?? "#overview";
		const location = {
			get hash() {
				return hash;
			},
			set hash(next: string) {
				hash = next.startsWith("#") ? next : `#${next}`;
			},
		};
		vi.stubGlobal("window", {
			location,
			localStorage: { getItem: () => null, setItem: vi.fn() },
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			scrollTo: vi.fn(),
			setTimeout: globalThis.setTimeout,
			clearTimeout: globalThis.clearTimeout,
		});
		vi.stubGlobal("document", {
			activeElement: null,
			body: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			querySelector: vi.fn(),
			getElementById: vi.fn(() => null),
			getRootNode() {
				return this;
			},
		});
		vi.stubGlobal("self", {});
		vi.stubGlobal("scrollTo", vi.fn());
		const refreshArchive = vi.fn(async () => undefined);
		const onSample = vi.fn();
		const onArchive = vi.fn();
		const onUnauthorized = vi.fn();
		const onSignOut = vi.fn(async () => undefined);
		const queryClient = new QueryClient();
		const rootRoute = createRootRoute();
		const workspaceRoute = createRoute({
			getParentRoute: () => rootRoute,
			id: "workspace",
			component: () => (
				<QueryClientProvider client={queryClient}>
					<Workspace
						session={session}
						privateArchive={sampleArchive}
						sample
						onSample={onSample}
						onArchive={onArchive}
						refreshArchive={refreshArchive}
						onUnauthorized={onUnauthorized}
						onSignOut={onSignOut}
						onAddAccount={vi.fn()}
					/>
				</QueryClientProvider>
			),
		});
		const indexRoute = createRoute({
			getParentRoute: () => workspaceRoute,
			path: "/",
		});
		const deviceRoute = createRoute({
			getParentRoute: () => workspaceRoute,
			path: "/devices/$deviceId",
			validateSearch: (search) => ({
				from: parseDeviceDetailSource(search.from),
			}),
		});
		const router = createRouter({
			routeTree: rootRoute.addChildren([
				workspaceRoute.addChildren([indexRoute, deviceRoute]),
			]),
			history: createMemoryHistory({ initialEntries: [initialEntry] }),
		});
		await router.load();
		const tree = mount(<RouterProvider router={router} />);
		await act(async () => undefined);
		return {
			tree,
			router,
			location,
			refreshArchive,
			onSample,
			onArchive,
			onUnauthorized,
			onSignOut,
		};
	}

	async function submitDeviceForm(tree: ReactTestRenderer) {
		const form = tree.root
			.findAllByType("form")
			.find((node) => node.props.className === "mt-5 space-y-4");
		if (!form) throw new Error("Missing sample device form");
		await act(async () => {
			form.props.onSubmit({ preventDefault() {}, stopPropagation() {} });
		});
	}

	type SampleDeviceDialogProps = {
		children?: ReactNode;
		onOverview: () => void;
		onCancel: () => void;
	};
	function sampleDeviceDialog(tree: ReactTestRenderer) {
		for (const dialog of tree.root.findAll(
			({ props }) =>
				"open" in props && typeof props.onOpenChange === "function",
		)) {
			let found: SampleDeviceDialogProps | undefined;
			const visit = (node: ReactNode): void => {
				if (found) return;
				if (Array.isArray(node)) {
					for (const child of node) visit(child);
					return;
				}
				if (!isValidElement<SampleDeviceDialogProps>(node)) return;
				if (
					typeof node.props.onOverview === "function" &&
					typeof node.props.onCancel === "function"
				)
					found = node.props;
				else visit(node.props.children);
			};
			visit(dialog.props.children);
			if (found)
				return {
					props: found,
					close: () => dialog.props.onOpenChange(false),
					isOpen: () => dialog.props.open as boolean,
				};
		}
		throw new Error("Sample device dialog not found");
	}

	function openDownloads(tree: ReactTestRenderer) {
		clickButton(tree, "Media");
		clickButton(tree, "Downloads");
	}

	/** On Overview the Ask button offers it. */
	async function openSampleDevice(tree: ReactTestRenderer) {
		act(() =>
			tree.root.findByType(HubAssistantBar).props.onRunAction("add-device"),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		return sampleDeviceDialog(tree);
	}

	it.each([
		[5, "Close"],
		[10, "Cancel"],
	] as const)("navigation.csv line %d closes Add device with %s", async (line, control) => {
		await act(async () => {
			await import("./add-device");
		});
		const sample = await mountSample(sampleSession, "/#overview");
		const dialog = await openSampleDevice(sample.tree);
		await act(async () => {
			if (control === "Close") dialog.close();
			else dialog.props.onCancel();
		});
		expect(dialog.isOpen()).toBe(false);
		expect(sample.location.hash).toBe("#overview");
		expect(
			sample.tree.root.findAll(
				(node) => node.type === "h1" && node.children.includes("Overview"),
			),
			`navigation.csv line ${line}`,
		).toHaveLength(1);
	});

	it.each([
		["root", "/#overview"],
		["non-root", "/devices/nas#overview"],
	] as const)("returns a device receipt to Overview from a %s route", async (_route, initialEntry) => {
		await act(async () => {
			await import("./add-device");
		});
		const sample = await mountSample(sampleSession, initialEntry);
		const dialog = await openSampleDevice(sample.tree);
		await act(async () => dialog.props.onOverview());
		expect(dialog.isOpen()).toBe(false);
		expect(sample.router.state.location.pathname).toBe("/");
		expect(sample.router.state.location.hash).toBe("overview");
		expect(sample.location.hash).toBe("#overview");
		expect(
			sample.tree.root.findAll(
				(node) => node.type === "h1" && node.children.includes("Overview"),
			),
		).toHaveLength(1);
	});

	it.each([
		["anonymous", undefined],
		["signed-in", sampleSession],
	] as const)("keeps %s sample state across typed device detail and Back", async (_role, session) => {
		await act(async () => {
			await Promise.all([
				import("./device-detail"),
				import("./inventory-table"),
			]);
		});
		const sample = await mountSample(session);

		openDownloads(sample.tree);
		clickButton(sample.tree, "Pause Planet Earth III");
		clickButton(sample.tree, "Systems");
		await act(async () => undefined);
		clickButton(sample.tree, "Media NAS");
		await act(async () => undefined);

		expect(sample.router.state.location.pathname).toBe("/devices/nas");
		expect(sample.router.state.location.search).toEqual({ from: "devices" });
		expect(
			sample.tree.root.findAll(
				(node) => node.props["data-device-state"] === "available",
			),
		).not.toHaveLength(0);

		clickButton(sample.tree, "Back to devices");
		await act(async () => undefined);
		expect(sample.router.state.location.pathname).toBe("/");
		expect(sample.router.state.location.hash.replace(/^#/, "")).toBe("devices");

		openDownloads(sample.tree);
		expect(findButton(sample.tree, "Resume Planet Earth III")).toBeDefined();
		expect(sample.location.hash).not.toBe("#welcome");
	});

	it.each([
		["direct #ai navigation", "/#ai"],
		["More navigation", "/#overview"],
	] as const)("opens the fake-only Hub AI demo through %s", async (_name, initialEntry) => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const sample = await mountSample(undefined, initialEntry);
		if (initialEntry !== "/#ai") {
			clickButton(sample.tree, "More");
			clickButton(sample.tree, "Hub AI and MCP");
		}
		for (let i = 0; i < 10; i++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
		const shown = () => JSON.stringify(sample.tree.toJSON());
		expect(sample.location.hash).toBe("#ai");
		expect(shown()).toContain("Example conversation.");
		expect(shown()).toContain("No AI model is used");
		expect(shown()).not.toContain("Administrator access is required");

		vi.stubGlobal("window", {
			...window,
			matchMedia: () => ({ matches: true }),
		});
		clickButton(sample.tree, "Is anything wrong right now?");
		await act(async () => undefined);
		expect(shown()).toContain("Checked 3 example readings");
		expect(shown()).toContain("Media pool");
		expect(shown()).toContain("5m old");

		clickButton(sample.tree, "Give Jellyfin a private address");
		await act(async () => undefined);
		expect(shown()).toContain("New private address");
		const form = sample.tree.root
			.findAllByType("form")
			.find(
				(node) =>
					node.findAll((child) =>
						child.children.includes("New private address"),
					).length > 0,
			);
		if (!form) throw new Error("Missing sample Hub AI form");
		await act(async () => form.props.onSubmit({ preventDefault() {} }));
		expect(shown()).toContain("2 changes wait for you");
		expect(shown()).toContain("Add watch.home.example");
		expect(shown()).toContain("sample-");

		clickButton(sample.tree, "Approve watch.home.example in the example");
		expect(shown()).toContain("Approved in the example");
		expect(shown()).toContain("No real change was made.");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sample.refreshArchive).not.toHaveBeenCalled();
		expect(sample.onArchive).not.toHaveBeenCalled();
		expect(sample.onSample).not.toHaveBeenCalled();
	});

	it.each([
		["anonymous", undefined],
		["signed-in", sampleSession],
	] as const)("opens the local Screen 01 demo for %s sample viewers and resets interaction state without API calls", async (_role, session) => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const sample = await mountSample(session);

		openDownloads(sample.tree);
		clickButton(sample.tree, "Pause Planet Earth III");
		expect(findButton(sample.tree, "Resume Planet Earth III")).toBeDefined();
		clickButton(sample.tree, "Review requests");
		expect(sample.location.hash).toBe("#requests");
		await act(async () => undefined);
		clickButton(sample.tree, "Approve request");
		clickButton(sample.tree, "View downloads");
		expect(
			sample.tree.root.findAll((node) => node.children.includes("North Shore")),
		).not.toHaveLength(0);

		clickButton(sample.tree, "More");
		clickButton(sample.tree, "Restart setup demo");

		expect(sample.location.hash).toBe("#welcome");
		expect(
			sample.tree.root.findAll(
				(node) => node.type === "h1" && node.children.includes("Home lab"),
			),
		).toHaveLength(1);
		expect(
			sample.tree.root.findAll((node) =>
				node.children.includes(
					"This sample shows how devices, services and alerts fit together.",
				),
			),
		).not.toHaveLength(0);
		expect(findButton(sample.tree, "Add device")).toBeDefined();
		expect(
			sample.tree.root.findAll((node) => node.children.includes("North Shore")),
		).toHaveLength(0);
		openDownloads(sample.tree);
		expect(findButton(sample.tree, "Pause Planet Earth III")).toBeDefined();
		expect(findButton(sample.tree, "Resume Planet Earth III")).toBeUndefined();
		expect(
			sample.tree.root.findAll((node) => node.children.includes("North Shore")),
		).toHaveLength(0);
		clickButton(sample.tree, "Review requests");
		expect(findButton(sample.tree, "Approve request")).toBeDefined();
		expect(
			sample.tree.root.findAll((node) =>
				node.children.includes("Awaiting review"),
			),
		).not.toHaveLength(0);

		clickButton(sample.tree, "More");
		clickButton(sample.tree, "Restart setup demo");
		await act(async () => {
			await import("./add-device");
		});
		clickButton(sample.tree, "Add device");
		await act(async () => undefined);
		expect(
			sample.tree.root.findAll(
				(node) =>
					typeof node.type === "string" && node.props.id === "device-name",
			),
		).toHaveLength(1);
		expect(
			sample.tree.root.find((node) => node.props.id === "device-name").props
				.value,
		).toBe("Backup NAS");
		await submitDeviceForm(sample.tree);
		expect(
			sample.tree.root.find((node) => node.props.id === "device-label"),
		).toBeDefined();
		await submitDeviceForm(sample.tree);
		expect(findButton(sample.tree, "Add to sample")).toBeDefined();
		await submitDeviceForm(sample.tree);
		expect(
			sample.tree.root.findAll((node) => node.children.includes(" · Example")),
		).not.toHaveLength(0);
		expect(
			sample.tree.root.findAll((node) =>
				node.children.includes("In this tab only"),
			),
		).not.toHaveLength(0);

		clickButton(sample.tree, "More");
		clickButton(sample.tree, "Restart setup demo");
		await act(async () => {
			await import("./inventory-table");
		});
		clickButton(sample.tree, "Systems");
		await act(async () => undefined);
		expect(
			sample.tree.root.findAll((node) => node.children.includes("Media NAS")),
		).not.toHaveLength(0);
		expect(
			sample.tree.root.findAll((node) => node.children.includes("Backup NAS")),
		).toHaveLength(0);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(sample.refreshArchive).not.toHaveBeenCalled();
		expect(sample.onArchive).not.toHaveBeenCalled();
		expect(sample.onSample).not.toHaveBeenCalled();
		expect(sample.onUnauthorized).not.toHaveBeenCalled();
		expect(sample.onSignOut).not.toHaveBeenCalled();
	});
});

describe("adaptive shell CSS contracts", () => {
	const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

	it("defines compact rail, mobile tab routing, local subnav, account menu, density, and zero overflow rules", () => {
		expect(css).toContain("overflow-x: clip;");
		expect(css).toContain(
			"grid-template-columns: calc(72px + var(--safe-left)) minmax(0, 1fr)",
		);
		// Phones show the views of a group too.
		expect(css).not.toMatch(/\.hub-subnav \{ display: none/);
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
		expect(css).toContain(".hub-more-groups");
		expect(css).toContain(".hub-empty-workspace");
	});

	it("reads the phone's safe areas in one place only", () => {
		for (const edge of ["top", "right", "bottom", "left"]) {
			expect(css.split(`env(safe-area-inset-${edge}`)).toHaveLength(2);
			expect(css).toContain(`var(--safe-${edge})`);
		}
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

	it("leads back to More from exactly the pages More lists", () => {
		const access = { sample: false, signedIn: true, isAdmin: true };
		expect(
			DESKTOP_PAGES.filter((page) => mobileBackPage(page, access) === "more"),
		).toEqual([
			"smart",
			"knowledge",
			"review",
			"connections",
			"ai",
			"settings",
			"admin",
		]);
		expect(mobileBackPage("devices", access)).toBeUndefined();
		expect(mobileBackPage("more", access)).toBeUndefined();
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

	it("maps Figma Overview and Containers services to their workspace destinations", () => {
		expect(serviceNavigationPage({ name: "Plex", category: "Media" })).toBe(
			"media",
		);
		expect(serviceNavigationPage({ name: "Jellyfin", category: "Media" })).toBe(
			"media",
		);
		expect(
			serviceNavigationPage({ name: "Sonarr", category: "Automation" }),
		).toBe("services");
		expect(
			serviceNavigationPage({ name: "Radarr", category: "Automation" }),
		).toBe("services");
		expect(serviceNavigationPage({ name: "Technitium", category: "DNS" })).toBe(
			"network",
		);
		expect(serviceNavigationPage({ name: "Caddy", category: "Proxy" })).toBe(
			"network",
		);
		expect(
			serviceNavigationPage({ name: "SABnzbd", category: "Downloads" }),
		).toBe("downloads");
		expect(
			serviceNavigationPage({
				name: "Series app",
				category: "Media",
				container: "media_sonarr",
			}),
		).toBe("services");
		expect(
			serviceNavigationPage({
				name: "Custom Wiki",
				category: "Docs",
				container: "wiki",
			}),
		).toBeUndefined();
		// Another product's name inside a name does not decide.
		for (const [name, category, container, page] of [
			["Overseerr for Plex", "Requests", undefined, "requests"],
			["Requests", "Requests", "plex-requests", "requests"],
			["Plex database backup", "Backup", undefined, undefined],
			["Wiki", "Docs", "caddy-wiki", undefined],
			["npm registry", "Development", "verdaccio", undefined],
			["AdGuardHome", "Other", undefined, "network"],
			["Nginx Proxy Manager", "Other", "proxy-npm-1", "network"],
			["Films", "Other", "media-radarr-1", "services"],
			["Radarr 4K", "Media", "radarr-4k", "services"],
			["Series", "Media", "sonarr-anime-1", "services"],
			["Films", "Media automation", undefined, "services"],
		] as const)
			expect(serviceNavigationPage({ name, category, container }), name).toBe(
				page,
			);
	});

	it("renders Routines as a top-level route without breadcrumbs or an Overview subnav", async () => {
		expect(
			resolveHubLocation({ pathname: "/routines", hash: "", search: "" }),
		).toBe("routines");

		let hash = "#routines";
		const location = {
			get hash() {
				return hash;
			},
			set hash(next: string) {
				hash = next.startsWith("#") ? next : `#${next}`;
			},
		};
		const quiet = {
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		};
		vi.stubGlobal("window", {
			...quiet,
			location,
			localStorage: { getItem: () => null, setItem: vi.fn() },
			scrollTo: vi.fn(),
			setTimeout: globalThis.setTimeout,
			clearTimeout: globalThis.clearTimeout,
		});
		vi.stubGlobal("document", {
			...quiet,
			activeElement: null,
			body: null,
			querySelector: vi.fn(),
			getElementById: vi.fn(() => null),
			getRootNode() {
				return this;
			},
		});
		vi.stubGlobal("self", {});
		vi.stubGlobal("scrollTo", vi.fn());
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const root = createRootRoute({
			component: () => (
				<QueryClientProvider client={client}>
					<Workspace
						session={undefined}
						privateArchive={sampleArchive}
						sample
						onSample={vi.fn()}
						onArchive={vi.fn()}
						refreshArchive={vi.fn(async () => undefined)}
						onUnauthorized={vi.fn()}
						onSignOut={vi.fn(async () => undefined)}
						onAddAccount={vi.fn()}
					/>
				</QueryClientProvider>
			),
		});
		const router = createRouter({
			routeTree: root,
			history: createMemoryHistory({ initialEntries: ["/#routines"] }),
		});
		await router.load();
		const tree = mount(<RouterProvider router={router} />);
		for (let i = 0; i < 4; i++) {
			await act(async () => {
				await new Promise((done) => setTimeout(done, 5));
			});
		}

		// Primary nav rail highlights Routines directly, never Overview.
		const routinesRailBtn = tree.root.find(
			(node) =>
				node.type === "button" && node.props["data-group"] === "routines",
		);
		const overviewRailBtn = tree.root.find(
			(node) =>
				node.type === "button" && node.props["data-group"] === "overview",
		);
		expect(routinesRailBtn.props["aria-current"]).toBe("page");
		expect(overviewRailBtn.props["aria-current"]).toBeUndefined();

		// The page has one header with its own name, and no trail of names above it.
		const header = tree.root.findByProps({ className: "hub-page-header" });
		expect(header.findByType("h1").children).toEqual(["Routines"]);
		expect(
			tree.root.findAll(
				(node) => node.type === "h1" || node.props.className === "hub-toolbar",
			),
		).toHaveLength(1);

		// Neither Routines nor Overview renders a local Overview subnav strip.
		expect(
			tree.root.findAll(
				(node) =>
					node.type === "nav" &&
					String(node.props.className ?? "").includes("hub-subnav"),
			),
		).toHaveLength(0);

		// Navigating to Overview and back to Routines via the primary rail takes 1 click.
		await act(async () => overviewRailBtn.props.onClick());
		expect(hash).toBe("#overview");
		await act(async () => routinesRailBtn.props.onClick());
		expect(hash).toBe("#routines");
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
