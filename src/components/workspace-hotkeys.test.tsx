import { HotkeyManager, HotkeysProvider } from "@tanstack/react-hotkeys";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { hotkeysPlatformForRequest } from "#/lib/hotkeys-platform";
import { ShortcutHelp, WorkspaceHotkeys } from "./workspace-hotkeys";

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
				canAddDevice={canAddDevice}
				onSearch={onSearch}
				onAddDevice={onAddDevice}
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
	const request = new Request("http://localhost", {
		headers: { "user-agent": agent },
	});
	const html = renderToStaticMarkup(
		<HotkeysProvider
			defaultOptions={{ platform: hotkeysPlatformForRequest(request) }}
		>
			<ShortcutHelp />
		</HotkeysProvider>,
	);
	expect(html).toContain("Search dashboard");
	expect(html).toContain(label);
	registration.unregister();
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
