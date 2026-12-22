import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	HubMobileTabs,
	HubNavRail,
	overviewSubtitle,
	resolveNavigationPanel,
} from "./hub";

const adminItems = [
	"overview",
	"devices",
	"network",
	"containers",
	"services",
	"smart",
	"media",
	"downloads",
	"requests",
	"knowledge",
	"connections",
	"ai",
	"settings",
	"admin",
] as const;

describe("HubNavRail and HubMobileTabs accessibility", () => {
	const noop = () => undefined;

	it("exposes accessible names, toggle state, and reachable owner avatar in compact icon rail mode", () => {
		const html = renderToStaticMarkup(
			<HubNavRail
				items={adminItems}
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
		expect(html).toContain('aria-label="Overview"');
		expect(html).toContain('aria-current="page" aria-label="Network"');
		expect(html).toContain('aria-label="Hub AI and MCP"');
		expect(html).toContain('aria-label="Admin settings"');
		expect(html).toContain('class="hub-rail-footer"');
		expect(html).toContain('aria-label="Ada Lovelace — Account and security"');
		expect(html).toContain(">AD<");
	});

	it("marks the toggle expanded, sets modal semantics for tablet overlay, and exposes sample actions", () => {
		const html = renderToStaticMarkup(
			<HubNavRail
				items={["overview", "devices", "media"]}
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
	});

	it("keeps the five mobile bottom tabs intact and marks More active for secondary pages", () => {
		const html = renderToStaticMarkup(
			<HubMobileTabs activePage="knowledge" onNavigate={noop} />,
		);

		expect(html).toContain('class="hub-tabs"');
		expect(html).toContain('aria-label="Main tabs"');
		expect(html).toContain(">Home<");
		expect(html).toContain(">Media<");
		expect(html).toContain(">Queue<");
		expect(html).toContain(">Network<");
		expect(html).toContain('aria-current="page"');
		expect(html).toContain(">More<");
	});
});

describe("adaptive shell CSS contracts", () => {
	const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

	it("defines tablet icon rail, desktop toggle grid tracks, pinned footer, and focus/tooltip styles", () => {
		expect(css).toContain("grid-template-columns: 72px minmax(0, 1fr)");
		expect(css).toContain(
			"@media (min-width: 768px) and (max-width: 1023.98px)",
		);
		expect(css).toContain('.anchor-hub[data-tablet-nav="collapsed"]');
		expect(css).toContain('.anchor-hub[data-tablet-nav="expanded"] .hub-rail');
		expect(css).toContain('.anchor-hub[data-desktop-nav="collapsed"]');
		expect(css).toContain("min-height: 0;");
		expect(css).toContain("overflow-y: auto;");
		expect(css).toContain(".hub-rail-footer");
		expect(css).toContain(".hub-tooltip");
		expect(css).toContain(".hub-tabs");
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
