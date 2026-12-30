import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { sessionRequest } from "#/lib/owner-request";
import type { ProxyState } from "#/lib/trusted-proxy.server";
import { ProxyCard } from "./proxy-question";

const render = (proxy: ProxyState, settled = false) =>
	renderToStaticMarkup(
		<ProxyCard
			proxy={proxy}
			settled={settled}
			busy={false}
			onAnswer={vi.fn()}
		/>,
	);
const npm = { address: "172.22.0.2", container: "npm-app-1.npm_default" };

it("asks one plain question with a yes and a no, without a variable or a restart", () => {
	const html = render({ state: "ask", ...npm, declined: false });
	expect(html).toContain("Is “npm-app-1” your own proxy?");
	expect(html).toContain("172.22.0.2");
	expect(html.match(/<button/g)).toHaveLength(2);
	expect(html).not.toMatch(/ANCHARR_|restart|X-Forwarded/i);
	expect(html).toContain("the program where you set up Ancharr’s web address");
	expect(html).toContain("without being slowed down");
	const dotted = { ...npm, container: "npm.app.npm_default" };
	expect(render({ state: "ask", ...dotted, declined: false })).toContain(
		"Is “npm.app” your own proxy?",
	);
});

it("offers no yes when the proxy cannot be told apart, and says what to do", () => {
	const html = render({
		state: "advice",
		address: "172.22.0.1",
		declined: false,
		otherNetwork: false,
	});
	expect(html).toContain("on one Docker network");
	expect(html).toContain("Hide this");
	expect(html).not.toMatch(/Yes|>[^<]*INSTALL\.md/);
	expect(html).toMatch(
		/href="https:\/\/github\.com\/kryptobaseddev\/ancharr\/[^"]+#enable-remote-https-access"/,
	);
	const other = render({
		state: "advice",
		address: "172.23.0.5",
		declined: false,
		otherNetwork: true,
	});
	expect(other).toContain("only on its main one");
	expect(other).toContain("Read the guide");
	expect(other).not.toContain("on one Docker network");
	const six = render({
		state: "advice",
		address: "fd00::2",
		declined: false,
		otherNetwork: false,
	});
	expect(six).toContain("only over IPv4");
	expect(six).not.toContain("on one Docker network");
});

it("shows a settled answer only in Admin, where it can be changed", () => {
	const declined: ProxyState = { state: "ask", ...npm, declined: true };
	const trusted: ProxyState = { state: "trusted", ...npm };
	for (const state of [declined, trusted, { state: "none" } as const])
		expect(render(state)).toBe("");
	expect(render(declined, true)).toContain("Yes, it is my proxy");
	expect(render(trusted, true)).toContain("Stop trusting it");
});

it("sends a made-up address with the question, so a proxy that hands it on is found out", async () => {
	const fetched = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => Response.json({ state: "none" }));
	await sessionRequest("/api/setup?proxy");
	await sessionRequest("/api/setup?wizard");
	const sent = fetched.mock.calls.map(([, init]) =>
		new Headers(init?.headers).get("X-Forwarded-For"),
	);
	fetched.mockRestore();
	expect(sent).toEqual(["192.0.2.1", null]);
});

it("is asked in setup, Admin, the review and Knowledge, and both routes use the answer", () => {
	const source = (file: string) =>
		readFileSync(join(import.meta.dirname, "..", file), "utf8");
	const hub = source("components/hub.tsx");
	expect(hub).toMatch(/<ProxyQuestion \/>\s*\{setupGuide\}/);
	expect(hub).toMatch(
		/<ProxyQuestion settled \/>\s*\{runsServer\(session\) && \(\s*<>\s*<UserAdmin \/>/,
	);
	for (const screen of ["review-page", "knowledge-explorer"])
		expect(source(`components/${screen}.tsx`)).toMatch(
			/canManage && <ProxyQuestion \/>/,
		);
	expect(source("routes/api.auth.$.ts")).toContain(
		"handleAuthRequest(request)",
	);
	expect(source("lib/auth-request.server.ts")).toMatch(/isTrustedProxy,\s*\)/);
	expect(source("routes/api.setup.ts")).toContain(
		"handleProxyQuestion(request, getRequestIP())",
	);
});
