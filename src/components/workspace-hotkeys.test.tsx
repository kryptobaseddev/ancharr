import { HotkeyManager, HotkeysProvider } from "@tanstack/react-hotkeys";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
} from "@tanstack/react-router";
import { hydrate } from "@tanstack/react-router/ssr/client";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { hotkeysPlatform } from "#/lib/hotkeys-platform";
import { ShortcutHelp, WorkspaceHotkeys } from "./workspace-hotkeys";

const runtime = vi.hoisted(() => ({
	side: "server" as "server" | "client",
	agent: undefined as string | undefined,
	responseHeaders: new Headers(),
}));
// Start's build picks one side per bundle; here a test picks it.
vi.mock("@tanstack/react-start", () => ({
	createIsomorphicFn: () => ({
		server: (server: () => unknown) => ({
			client: (client: () => unknown) => () =>
				runtime.side === "server" ? server() : client(),
		}),
	}),
}));
vi.mock("@tanstack/react-start/server", () => ({
	getRequestHeader: (name: string) =>
		name === "user-agent" ? runtime.agent : undefined,
	getResponseHeader: (name: string) => runtime.responseHeaders.get(name),
	setResponseHeader: (name: string, value: string) =>
		runtime.responseHeaders.set(name, value),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function documentShim() {
	const document = new EventTarget() as EventTarget & Record<string, unknown>;
	Object.assign(document, {
		nodeType: 9,
		document: undefined,
		activeElement: {
			localName: "body",
			nodeType: 1,
			getAttribute: () => undefined,
			hasAttribute: () => false,
		},
	});
	document.document = document;
	return document;
}

let document = documentShim();
Object.assign(globalThis, { document });
Object.defineProperty(globalThis, "navigator", {
	value: { userAgent: "Mac OS X" },
	configurable: true,
});

afterEach(() => {
	document = documentShim();
	Object.assign(globalThis, { document });
	runtime.responseHeaders = new Headers();
	HotkeyManager.resetInstance();
	vi.restoreAllMocks();
});

function press(key: string, code: string, shiftKey = false) {
	const event = new Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(event, {
		key,
		code,
		altKey: true,
		shiftKey,
		ctrlKey: false,
		metaKey: false,
		repeat: false,
		getModifierState: () => false,
		composedPath: () => [document],
	});
	document.dispatchEvent(event);
}

function mount(canAddDevice = true) {
	const onSearch = vi.fn();
	const onAddDevice = vi.fn();
	const onHelp = vi.fn();
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<WorkspaceHotkeys
				addLabel={canAddDevice ? "Add device" : undefined}
				onSearch={onSearch}
				onAdd={onAddDevice}
				onHelp={onHelp}
			/>,
		);
	});
	if (!tree) throw new Error("WorkspaceHotkeys did not mount");
	return { tree, onSearch, onAddDevice, onHelp };
}

function textField(localName: string) {
	return {
		localName,
		nodeType: 1,
		type: localName === "input" ? "text" : undefined,
		readOnly: false,
		isContentEditable: localName === "div",
		getAttribute: () => undefined,
		hasAttribute: () => false,
	};
}

it.each([
	["Mac OS X", "⌘"],
	["Windows NT 10.0", "Ctrl+K"],
])("formats registered shortcuts for a %s request during SSR", (agent, label) => {
	const registration = HotkeyManager.getInstance().register(
		"Mod+K",
		() => undefined,
		{ meta: { name: "Search dashboard" } },
	);
	runtime.side = "server";
	runtime.agent = agent;
	const html = renderToStaticMarkup(
		<HotkeysProvider defaultOptions={{ platform: hotkeysPlatform() }}>
			<ShortcutHelp />
		</HotkeysProvider>,
	);
	expect(html).toContain("Search dashboard");
	expect(html).toContain(label);
	registration.unregister();
});

it("separates incompatible User-Agent HTML variants without replacing response policy", () => {
	runtime.side = "server";
	runtime.responseHeaders = new Headers({
		Vary: "Accept-Encoding",
		"Cache-Control": "public, max-age=60",
		"Content-Security-Policy": "frame-ancestors 'none'",
	});
	const render = (agent: string) => {
		runtime.agent = agent;
		const registration = HotkeyManager.getInstance().register(
			"Mod+K",
			() => undefined,
			{ meta: { name: "Search dashboard" } },
		);
		const html = renderToStaticMarkup(
			<HotkeysProvider defaultOptions={{ platform: hotkeysPlatform() }}>
				<ShortcutHelp />
			</HotkeysProvider>,
		);
		registration.unregister();
		return html;
	};
	const mac = render("Mac OS X");
	const windows = render("Windows NT 10.0");
	expect(mac).toContain("⌘");
	expect(windows).toContain("Ctrl+K");
	expect(mac).not.toBe(windows);
	expect(runtime.responseHeaders.get("Vary")).toBe(
		"Accept-Encoding, User-Agent",
	);
	expect(runtime.responseHeaders.get("Cache-Control")).toBe(
		"public, max-age=60",
	);
	expect(runtime.responseHeaders.get("Content-Security-Policy")).toBe(
		"frame-ancestors 'none'",
	);
});

it.each([
	"Accept-Encoding, user-agent",
	"*",
])("keeps the existing Vary policy %s intact", (vary) => {
	runtime.side = "server";
	runtime.responseHeaders = new Headers({ Vary: vary });
	hotkeysPlatform();
	expect(runtime.responseHeaders.get("Vary")).toBe(vary);
});

it("hydrates with the platform the server rendered, not the browser's own", async () => {
	const root = createRootRoute({ loader: () => hotkeysPlatform() });
	const routeTree = root.addChildren([
		createRoute({ getParentRoute: () => root, path: "/" }),
	]);
	const start = (isServer: boolean) =>
		createRouter({
			routeTree,
			history: createMemoryHistory({ initialEntries: ["/"] }),
			isServer,
			origin: "http://localhost",
		});
	runtime.side = "server";
	runtime.agent = "Windows NT 10.0";
	vi.stubGlobal("self", globalThis);
	const server = start(true);
	await server.load();
	const matches = server.state.matches.map((match) => ({
		i: match.id.replaceAll("/", "#"),
		l: match.loaderData,
		s: match.status,
		u: match.updatedAt,
		ssr: true,
	}));
	expect(matches[0]?.l).toBe("windows");

	runtime.side = "client";
	document.querySelector = () => null;
	vi.stubGlobal(
		"window",
		Object.assign(new EventTarget(), {
			$_TSR: {
				router: { manifest: undefined, matches },
				buffer: [],
				h: () => undefined,
				e: () => undefined,
				c: () => undefined,
				p: (script: () => void) => script(),
			},
		}),
	);
	const client = start(false);
	await hydrate(client);
	expect(client.state.matches[0]?.loaderData).toBe("windows");
	await client.invalidate();
	expect(client.state.matches[0]?.loaderData).toBe("mac");
	vi.unstubAllGlobals();
});

it("keeps the platform through navigation, a reload of the root and a failed page, without a request", async () => {
	const fetched = vi.fn(() => Promise.reject(new Error("offline")));
	vi.stubGlobal("fetch", fetched);
	vi.stubGlobal("window", new EventTarget());
	vi.stubGlobal("self", globalThis);
	runtime.side = "client";
	runtime.agent = "Windows NT 10.0";
	const root = createRootRoute({ loader: () => hotkeysPlatform() });
	let broken = true;
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({ getParentRoute: () => root, path: "/" }),
			createRoute({
				getParentRoute: () => root,
				path: "/page",
				loader: () => {
					if (broken) throw new Error("page failed");
				},
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
		isServer: false,
		origin: "http://localhost",
	});
	const go = async (path: string) => {
		router.history.push(path);
		await router.load();
	};
	const platform = () => router.state.matches[0]?.loaderData;
	await router.load();
	expect(platform()).toBe("mac");
	await go("/");
	await router.invalidate();
	expect(platform()).toBe("mac");
	await go("/page");
	expect(router.state.matches.at(-1)?.status).toBe("error");
	expect(platform()).toBe("mac");
	broken = false;
	await router.invalidate();
	expect(router.state.matches.at(-1)?.status).toBe("success");
	expect(platform()).toBe("mac");
	expect(fetched).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
});

it("runs search, add, and help on macOS Option chords", () => {
	const { onSearch, onAddDevice, onHelp } = mount();
	press("˚", "KeyK");
	press("A", "KeyA", true);
	press("/", "Slash");
	expect(onSearch).toHaveBeenCalledTimes(1);
	expect(onAddDevice).toHaveBeenCalledTimes(1);
	expect(onHelp).toHaveBeenCalledTimes(1);
});

it("does nothing in text fields or when adding is unavailable", () => {
	const typing = mount();
	for (const localName of ["input", "textarea", "div"]) {
		document.activeElement = textField(localName);
		press("˚", "KeyK");
		press("A", "KeyA", true);
		press("/", "Slash");
	}
	expect(typing.onSearch).not.toHaveBeenCalled();
	expect(typing.onAddDevice).not.toHaveBeenCalled();
	expect(typing.onHelp).not.toHaveBeenCalled();
	act(() => typing.tree.unmount());

	document.activeElement = { ...textField("body"), type: undefined };
	const { onAddDevice, onSearch } = mount(false);
	press("˚", "KeyK");
	press("A", "KeyA", true);
	expect(onSearch).toHaveBeenCalledTimes(1);
	expect(onAddDevice).not.toHaveBeenCalled();
});

it("does nothing after unmount", () => {
	const { tree, onSearch, onAddDevice, onHelp } = mount();
	act(() => tree.unmount());
	press("˚", "KeyK");
	press("A", "KeyA", true);
	press("/", "Slash");
	expect(onSearch).not.toHaveBeenCalled();
	expect(onAddDevice).not.toHaveBeenCalled();
	expect(onHelp).not.toHaveBeenCalled();
});
