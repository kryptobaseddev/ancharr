import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import { HubAIView } from "./hub";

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
		"inventory-table",
	]) {
		expect(hubSource).not.toMatch(eagerSurfaceImport(module));
		expect(hubSource).toContain(`import("./${module}")`);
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

it("gives lazy page surfaces accessible local fallbacks", () => {
	for (const [component, label] of [
		["NetworkTopology", "network topology"],
		["ContainerInventory", "container inventory"],
		["MediaRequests", "media requests"],
	]) {
		const componentStart = hubSource.indexOf(`<${component}\n`);
		const boundaryStart = hubSource.lastIndexOf("<Suspense", componentStart);
		expect(componentStart).toBeGreaterThan(-1);
		expect(boundaryStart).toBeGreaterThan(-1);
		const fallback = hubSource.slice(boundaryStart, componentStart);
		expect(fallback).toContain(`Loading ${label}…`);
		expect(fallback).toContain('aria-busy="true"');
		expect(fallback).toContain('aria-live="polite"');
	}
});
