import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Suspense } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { LiveSetup } from "./getting-started";
import { HubAIView, pageScreens } from "./hub";
import { lazyScreen, ScreenStatus, useScreens } from "./lazy-screen";
import { NetworkProfileForm } from "./network-profile";

const props = {
	sample: false,
	signedIn: true,
	isAdmin: true,
	onSample: () => undefined,
	onKnowledge: () => undefined,
	onApproved: async () => undefined,
	onUnauthorized: () => undefined,
};

const hubSource = readFileSync(
	resolve(process.cwd(), "src/components/hub.tsx"),
	"utf8",
);

function eagerSurfaceImport(module: string): RegExp {
	return new RegExp(
		`^(?:import|export)\\s+(?!type\\b)[^;]*?(?:from\\s*)?["'](?:\\./|#/components/)${module}(?:\\.[jt]sx?)?["'];`,
		"m",
	);
}

it("shares a single code request across intent and navigation, starting siblings together", async () => {
	const load = vi.fn(async () => ({
		default: ({ label }: { label: string }) => <p>{label}</p>,
	}));
	const First = lazyScreen(load);
	const Second = lazyScreen(load);
	expect(load).not.toHaveBeenCalled();
	const intent = First.preload();
	expect(First.preload()).toBe(intent);
	expect(load).toHaveBeenCalledTimes(1);
	function Destination() {
		useScreens([First, Second]);
		return <First label="Ready" />;
	}
	renderToString(
		<Suspense fallback={null}>
			<Destination />
		</Suspense>,
	);
	expect(load).toHaveBeenCalledTimes(2);
	const View = await intent;
	expect(renderToStaticMarkup(<View label="Ready" />)).toBe("<p>Ready</p>");
	expect(First.preload()).toBe(intent);
});

it("keeps a failed preload quiet, and asks again once somebody opens the screen", async () => {
	const load = vi.fn(async (): Promise<never> => {
		throw new Error("/private/chunk.js");
	});
	const Failed = lazyScreen(load);
	await Failed.preload();
	// A failed hover is not the answer to a later click.
	const View = await Failed.open();
	expect(load).toHaveBeenCalledTimes(2);
	if (!View) throw new Error("expected a failed view");
	expect(() => renderToStaticMarkup(<View />)).toThrow(/^View unavailable$/);
	// Opened and failed: only the owner's reload asks once more.
	// The boundary shows the failure at once; nothing waits.
	expect(Failed.open()).toBeUndefined();
	expect(() => renderToStaticMarkup(<Failed />)).toThrow(/^View unavailable$/);
	expect(await Failed.preload()).toBe(View);
	expect(load).toHaveBeenCalledTimes(2);
});

it("draws a loaded screen at once, without waiting again", async () => {
	const Loaded = lazyScreen(async () => ({ default: () => <p>Ready</p> }));
	await Loaded.preload();
	expect(Loaded.open()).toBeUndefined();
	expect(renderToStaticMarkup(<Loaded />)).toBe("<p>Ready</p>");
});

it("prepares only the intended and accessible lazy surfaces", () => {
	const admin = { sample: false, signedIn: true, isAdmin: true };
	const sample = { ...admin, sample: true };
	const member = { ...admin, isAdmin: false };
	expect(pageScreens("overview", admin)).toEqual([]);
	expect(pageScreens("network", admin)).toHaveLength(2);
	expect(pageScreens("connections", admin)).toHaveLength(2);
	expect(pageScreens("welcome", admin)).toEqual([LiveSetup]);
	expect(pageScreens("network-setup", admin)).toContain(NetworkProfileForm);
	expect(pageScreens("devices/nas", admin)[0]).not.toBe(
		pageScreens("devices", admin)[0],
	);
	for (const page of [
		"ai",
		"admin",
		"connections",
		"network-setup",
		"requests",
		"welcome",
	]) {
		expect(pageScreens(page, admin).length).toBeGreaterThan(0);
		expect(pageScreens(page, member)).toEqual([]);
		expect(pageScreens(page, sample)).toEqual([]);
	}
	expect(pageScreens("settings", sample)).toEqual([]);
	expect(pageScreens("settings", member)).toHaveLength(1);
	for (const page of ["knowledge", "routines", "containers"])
		expect(pageScreens(page, admin)).toHaveLength(1);
	// The scene controls are for administrators of a real home only.
	expect(pageScreens("smart", admin)).toHaveLength(2);
	expect(pageScreens("smart", member)).toHaveLength(1);
	expect(pageScreens("smart", sample)).toHaveLength(1);
});

it("announces the requested destination before showing a slow-load indicator", () => {
	const status = renderToStaticMarkup(<ScreenStatus label="Knowledge" />);
	expect(status).toContain('aria-live="polite"');
	expect(status).toContain("sr-only");
	expect(status).toContain("Loading Knowledge…");
	expect(renderToStaticMarkup(<ScreenStatus />)).not.toContain("Loading");
});

it("keeps sample and member Hub AI states outside the lazy boundary", () => {
	const sample = renderToStaticMarkup(
		<HubAIView {...props} sample isAdmin={false} signedIn={false} />,
	);
	const member = renderToStaticMarkup(<HubAIView {...props} isAdmin={false} />);

	expect(sample).toContain("This sample contains example inventory only.");
	expect(sample).toContain("Sign in to your hub");
	expect(member).toContain("Administrator access is required.");
	for (const html of [sample, member]) {
		expect(html).not.toContain("Loading Hub AI");
		expect(html).not.toContain("aria-busy");
	}
});

it("renders an accessible Suspense fallback for the private admin Hub AI", () => {
	const html = renderToString(<HubAIView {...props} />);

	expect(html).toContain('aria-busy="true"');
	expect(html).toContain('aria-live="polite"');
	expect(html).toContain("Loading Hub AI…");
});

it("defers off-Overview surfaces so they stay out of the first-load bundle", () => {
	for (const module of [
		"connection-manager",
		"routine-settings",
		"device-detail",
		"notifications",
		"account-settings",
		"agent-keys",
		"user-admin",
		"network-topology",
		"container-inventory",
		"smart-home",
		"media-requests",
		"route-setup",
		"tailscale-tagging",
		"add-device",
		"add-service",
		"inline-ask",
		"device-inventory-db",
		"workspace-hotkeys",
		"inventory-table",
	]) {
		expect(hubSource).not.toMatch(eagerSurfaceImport(module));
		expect(hubSource).toContain(`import("./${module}")`);
	}
});

it("keeps device link helpers independent of the detail screen", () => {
	for (const source of ["hub-navigation.ts", "hub-assistant.tsx"]) {
		const file = readFileSync(
			resolve(process.cwd(), "src/components", source),
			"utf8",
		);
		expect(file).not.toMatch(eagerSurfaceImport("device-detail"));
	}
});

it("detects eager aliases, side-effect imports, and re-exports", () => {
	for (const statement of [
		'import { AddDevice } from "./add-device";',
		'import "./add-device";',
		'import { AddDevice } from "#/components/add-device";',
		'export { AddDevice } from "./add-device";',
		'export * from "#/components/add-device";',
	]) {
		expect(statement).toMatch(eagerSurfaceImport("add-device"));
	}
	for (const statement of [
		'import type { AddDeviceProps } from "./add-device";',
		'const AddDevice = lazy(() => import("./add-device"));',
	]) {
		expect(statement).not.toMatch(eagerSurfaceImport("add-device"));
	}
});

it("wraps each lazy page fallback in its own accessible SuspenseBoundary", () => {
	const tags = [...hubSource.matchAll(/<\/?(?:\w+\.)?Suspense\w*(?=[\s>])/g)];
	for (const [component, label] of [
		["HubAI", "Hub AI"],
		["KnowledgeExplorer", "knowledge base"],
		["Connections", "connections"],
		["SourceSuggestions", "source suggestions"],
		["InventoryTable", "inventory"],
		["NetworkTopology", "network topology"],
		["ContainerInventory", "container inventory"],
		["MediaRequests", "media requests"],
	]) {
		const start = hubSource.search(new RegExp(`<${component}\\b`));
		expect(start, component).toBeGreaterThan(-1);
		// Include closing tags so a previous sibling cannot satisfy a missing wrapper.
		const opener = tags.filter((tag) => tag.index < start).at(-1);
		const closer = tags.find((tag) => tag.index > start);
		expect(opener?.[0], component).toBe("<SuspenseBoundary");
		expect(closer?.[0], component).toBe("</SuspenseBoundary");
		const fallback = hubSource.slice(opener?.index, start);
		expect(fallback).toContain(`Loading ${label}…`);
		expect(fallback).toContain('aria-busy="true"');
		expect(fallback).toContain('aria-live="polite"');
	}
});

function outerBoundary(start: string, end: string, resetKey: string) {
	const region =
		hubSource.split(start)[1]?.split(end)[0]?.trim().replace(/\s+/g, " ") ?? "";
	expect(region.match(/<\/?(?:\w+\.)?Suspense\w*(?=[\s>])/g)).toEqual([
		"<SuspenseBoundary",
		"</SuspenseBoundary",
	]);
	expect(
		region.startsWith(`<SuspenseBoundary key={${resetKey}} fallback={`),
	).toBe(true);
	expect(region).toContain('aria-busy="true" aria-live="polite"');
	expect(region).toContain("Loading…");
	return region;
}

it("resets the hub body boundary when the workspace or destination changes", () => {
	const body = outerBoundary(
		'<div className="hub-body">',
		"</main>",
		`\`\${workspaceScope}:\${page}:\${welcome}:\${networkSetup}:\${selectedDeviceId ?? ""}\``,
	);
	expect(body).toMatch(/> \{content\(\)\} <\/SuspenseBoundary> <\/div>$/);
});

it("keys the dialog boundary by panel and keeps Close outside the failed view", () => {
	const dialog = outerBoundary(
		"</Dialog.Description>",
		"</Dialog.Content>",
		'typeof panel === "object" ? panel.title : panel',
	);
	expect(dialog).toContain(
		'> {panel === "notifications" ? ( <NotificationCenter',
	);
	expect(dialog).toContain(
		"<span ref={focusLoadedDialogControl} hidden /> </SuspenseBoundary> <Dialog.Close asChild>",
	);
	expect(dialog).toMatch(
		/<Dialog\.Close asChild> <Button [^>]*aria-label="Close"[^>]*>.*<\/Button> <\/Dialog\.Close>$/,
	);
});
