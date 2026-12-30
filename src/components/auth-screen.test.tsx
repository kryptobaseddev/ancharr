import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { AuthCaptcha } from "./auth-captcha";
import {
	AuthScreen,
	lastLoginLabel,
	SetupPasswords,
	setupPasswordError,
} from "./auth-screen";
import { SetupApproval } from "./setup-approval";

const actions = { onSample: () => undefined, onSetupComplete: () => undefined };

afterEach(() => vi.unstubAllGlobals());

it("starts with owner details and explains which address signs in", () => {
	const html = renderToStaticMarkup(<AuthScreen {...actions} needsSetup />);
	expect(html).toContain("Step 1 of 2");
	expect(html).toContain(">Display name</label>");
	expect(html).not.toContain(">Username</label>");
	expect(html).toContain('for="setup-name"');
	expect(html).toContain('for="setup-email"');
	expect(html).toContain('aria-describedby="auth-intro"');
	expect(html).toContain("use this email address to sign in");
	expect(html).toContain("Continue");
	expect(html).not.toContain('name="password"');
	expect(html).not.toContain('name="setupCode"');
	expect(html).toContain("Explore sample dashboard");
});

it("accepts 12–128 characters and requires exact confirmation", () => {
	for (const length of [11, 12, 128, 129]) {
		const value = "x".repeat(length);
		expect(setupPasswordError(value, value)).toBe(
			length === 12 || length === 128 ? "" : "Use 12–128 characters.",
		);
	}
	const password = "x".repeat(12);
	const error = setupPasswordError(password, `${password} `);
	expect(error).toContain("don’t match");
	const html = renderToStaticMarkup(<SetupPasswords error={error} />);
	expect(html.match(/type="password"/g)).toHaveLength(2);
	expect(html.match(/autocomplete="new-password"/gi)).toHaveLength(2);
	expect(html).toContain('aria-label="Show passwords"');
	expect(html).toContain(
		'aria-controls="setup-password setup-confirm-password"',
	);
	expect(html).toContain('for="setup-confirm-password"');
	expect(html).toContain('aria-invalid="true"');
	expect(html).toContain('aria-describedby="setup-match-error"');
	expect(html).toContain('id="setup-match-error" role="alert"');
});

it("keeps sign-in and passkey access for an existing owner and hides forgot-password without email delivery", () => {
	const html = renderToStaticMarkup(
		<AuthScreen {...actions} needsSetup={false} />,
	);
	expect(html).toContain('id="sign-in-password"');
	expect(html).toContain(">Password</label>");
	expect(html).toContain("Use a passkey");
	expect(html).not.toContain("Forgot password?");
	expect(html).not.toContain("Step 1 of 2");
});

it("asks for the server setup code only outside local setup", () => {
	const local = renderToStaticMarkup(<SetupApproval localSetup />);
	const remote = renderToStaticMarkup(<SetupApproval localSetup={false} />);
	expect(local).not.toContain('name="setupCode"');
	expect(remote).toContain('name="setupCode"');
	expect(remote).toContain('for="setup-code"');
	expect(remote).toContain(
		"one-time code is separate from your account password",
	);
	expect(remote).toContain(".setup-code</code> file beside the database");
});

it("reuses the complete sign-in flow for account addition and labels known last-login methods", () => {
	const html = renderToStaticMarkup(
		<AuthScreen
			{...actions}
			needsSetup={false}
			onComplete={() => undefined}
			onCancel={() => undefined}
		/>,
	);
	expect(html).toContain("Add an account");
	expect(html).toContain("current account stays available");
	expect(html).toContain("Cancel account addition");
	expect(html).not.toContain("Explore sample dashboard");
	expect(html).not.toContain("Continue as guest");
	for (const [method, label] of [
		["email", "Email and password"],
		["username", "Username and password"],
		["phone", "Phone and password"],
		["passkey", "Passkey"],
		["magic-link", "Email sign-in link"],
		["email-otp", "Email one-time code"],
		["anonymous", "Guest session"],
	] as const)
		expect(lastLoginLabel(method)).toBe(label);
	expect(lastLoginLabel("unrecognized")).toBe("");
	expect(lastLoginLabel(null)).toBe("");
});

it("keeps an accessible recovery alternative beside bot verification", () => {
	const html = renderToStaticMarkup(
		<AuthCaptcha
			config={{
				provider: "cloudflare-turnstile",
				siteKey: "synthetic-sitekey",
				endpoints: ["/sign-in/email"],
			}}
		/>,
	);
	expect(html).toContain("Having trouble with bot verification?");
	expect(html).toContain("Use a passkey when available");
	expect(html).toContain("<fieldset");
	expect(html).toContain("Cloudflare Turnstile verification");
	expect(html).not.toContain("<script");
});

/** The real hub page for a signed-out visitor who opened `hash`. */
async function openSignedOut(hash: string) {
	vi.resetModules();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const storage = {
		getItem: () => null,
		setItem: () => undefined,
		removeItem: () => undefined,
	};
	const events = {
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
	};
	const location = {
		origin: "http://localhost",
		href: "http://localhost/",
		pathname: "/",
		search: "",
		hash,
	};
	vi.stubGlobal("window", {
		...events,
		dispatchEvent: () => true,
		location,
		localStorage: storage,
		sessionStorage: storage,
		scrollTo: () => undefined,
		setTimeout: globalThis.setTimeout,
		clearTimeout: globalThis.clearTimeout,
	});
	vi.stubGlobal("document", {
		...events,
		activeElement: null,
		cookie: "",
		body: null,
		visibilityState: "visible",
		querySelector: () => null,
		getElementById: () => null,
		getRootNode() {
			return this;
		},
	});
	vi.stubGlobal("self", {});
	vi.stubGlobal("scrollTo", () => undefined);
	const requests: string[] = [];
	vi.stubGlobal(
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = input instanceof Request ? input : undefined;
			const { pathname } = new URL(
				request?.url ?? String(input),
				"http://localhost",
			);
			requests.push(`${init?.method ?? request?.method ?? "GET"} ${pathname}`);
			if (pathname === "/api/setup")
				return Response.json({ needsSetup: false });
			if (pathname === "/api/auth/get-session") return Response.json(null);
			return Response.json({}, { status: 401 });
		},
	);
	const { Hub } = await import("./hub");
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const history = createMemoryHistory({ initialEntries: [`/${hash}`] });
	const router = createRouter({
		routeTree: createRootRoute({
			component: () => (
				<QueryClientProvider client={client}>
					<Hub />
				</QueryClientProvider>
			),
		}),
		history,
	});
	// A browser tells the router about a new hash; the memory history has to be told.
	let current = hash;
	Object.defineProperty(location, "hash", {
		get: () => current,
		set: (next: string) => {
			current = `#${next.replace(/^#/, "")}`;
			history.push(`/${current}`);
		},
	});
	await router.load();
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<RouterProvider router={router} />);
	});
	const page = () => JSON.stringify(tree.toJSON());
	const settle = () =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	const button = () =>
		tree.root
			.findAllByType("button")
			.find((item) => item.children.includes(" Explore sample dashboard"));
	for (let tries = 0; !button() && tries < 150; tries++) await settle();
	return {
		location,
		page,
		requests,
		explore: async () => {
			await act(async () => button()?.props.onClick({}));
			for (let tries = 0; tries < 10; tries++) await settle();
		},
		close: async () => {
			await act(async () => tree.unmount());
			client.clear();
		},
	};
}

it.each([
	["#connections", "#overview"],
	["#connections/dns-1", "#overview"],
	["#admin", "#overview"],
	["#settings", "#overview"],
	["#devices", "#devices"],
])(
	"enters the sample from %s on %s",
	async (from, to) => {
		const hub = await openSignedOut(from);
		// The private address shows sign-in only, until the sample is chosen.
		expect(hub.page()).toContain("auth-shell");
		expect(hub.location.hash).toBe(from);
		const before = hub.requests.length;

		await hub.explore();
		expect(hub.location.hash).toBe(to);
		expect(hub.page()).not.toContain("auth-shell");
		expect(hub.page()).toContain("hub-main");
		expect(hub.page()).not.toContain("Private workspace required");
		// The sample reads nothing private and writes nothing.
		expect(
			hub.requests
				.slice(before)
				.filter((request) => request !== "GET /api/auth/get-session"),
		).toEqual([]);
		await hub.close();
	},
	20_000,
);
