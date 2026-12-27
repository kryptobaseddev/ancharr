import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { HubHost } from "./hub-data";
import { InventoryTable } from "./inventory-table";

const useVirtualizerMock = vi.hoisted(() => vi.fn());
const lifecycleWarning = vi.hoisted(
	() => "flushSync was called from inside a lifecycle method",
);

vi.mock("@tanstack/react-virtual", () => ({
	useVirtualizer: (options: { count: number; useFlushSync?: boolean }) => {
		useVirtualizerMock(options);
		if (options.useFlushSync !== false) console.error(lifecycleWarning);
		return {
			getTotalSize: () => options.count * 64,
			getVirtualItems: () =>
				Array.from({ length: options.count }, (_, index) => ({
					index,
					start: index * 64,
				})),
		};
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const host: HubHost = {
	id: "nas",
	name: "Media NAS",
	role: "Computer",
	ip: "192.0.2.42",
};
const props = {
	hosts: [host],
	services: [],
	selectDevice: () => undefined,
	selectService: () => undefined,
};
let trees: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of trees) act(() => tree.unmount());
	trees = [];
	useVirtualizerMock.mockClear();
	vi.restoreAllMocks();
});

function mount(extra: Partial<Parameters<typeof InventoryTable>[0]> = {}) {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(<InventoryTable {...props} {...extra} />);
	});
	if (!tree) throw new Error("InventoryTable did not mount");
	trees.push(tree);
	return tree;
}

it("disables synchronous flushing without the React 19 lifecycle warning", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	mount();
	expect(useVirtualizerMock).toHaveBeenCalledWith(
		expect.objectContaining({ useFlushSync: false }),
	);
	expect(
		error.mock.calls.some((call) => String(call[0]).includes(lifecycleWarning)),
	).toBe(false);
});

it("renders accessible kind and undo controls that invoke their actions", () => {
	const onRoleChange = vi.fn();
	const onUndoRole = vi.fn();
	const tree = mount({
		onRoleChange,
		onUndoRole,
		undoRoleIds: new Set(["nas"]),
	});
	const select = tree.root.findByProps({ "aria-label": "Kind for Media NAS" });
	expect(select.props.value).toBe("Computer");
	act(() => select.props.onChange({ target: { value: "NAS" } }));
	expect(onRoleChange).toHaveBeenCalledWith(host, "NAS");
	const undo = tree.root.findByProps({ children: "Undo kind" });
	act(() => undo.props.onClick());
	expect(onUndoRole).toHaveBeenCalledWith(host);
});

it("renders read-only kind text without editing callbacks", () => {
	const tree = mount();
	expect(
		tree.root.findAllByProps({ "aria-label": "Kind for Media NAS" }),
	).toEqual([]);
	expect(JSON.stringify(tree.toJSON())).toContain("Computer");
	expect(JSON.stringify(tree.toJSON())).not.toContain("Undo kind");
});
