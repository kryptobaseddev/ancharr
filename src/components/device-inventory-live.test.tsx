import { QueryClient } from "@tanstack/query-core";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import { DeviceInventoryDb } from "./device-inventory-db";
import type { HubHost } from "./hub-data";
import type { InventoryTable } from "./inventory-table";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Shown = Parameters<typeof InventoryTable>[0];
const shown = vi.hoisted(() => ({ last: undefined as unknown }));
vi.mock("./inventory-table", () => ({
	InventoryTable: (props: Shown) => {
		shown.last = props;
		return null;
	},
}));
const table = () => shown.last as Shown;
const save = vi.hoisted(() => vi.fn());
vi.mock("./kind-choice", async (original) => ({
	...(await original<typeof import("./kind-choice")>()),
	saveKind: save,
}));
const { KindProblem } = await import("./kind-choice");

const nas: HubHost = { id: "nas", name: "NAS", role: "NAS", ip: "192.0.2.4" };
const box: HubHost = { id: "box", name: "Box", role: "TV", ip: "192.0.2.5" };
let tree: ReactTestRenderer | undefined;
afterEach(async () => {
	await act(async () => tree?.unmount());
	save.mockReset();
});

async function open(canEdit = true) {
	const queryClient = new QueryClient();
	// What the server holds, and what the page read last.
	let stored = [nas];
	const read = () =>
		queryClient.setQueryData(workspaceSnapshotQuery("u").queryKey, {
			userId: "u",
			archive: { version: 1, inventory: { hosts: stored }, facts: [] },
		});
	read();
	const view = () => (
		<QueryClientProvider client={queryClient}>
			<DeviceInventoryDb
				userId="u"
				hosts={stored}
				canEdit={canEdit}
				services={[]}
				selectDevice={() => undefined}
				selectService={() => undefined}
				onSaved={async () => {
					read();
				}}
			/>
		</QueryClientProvider>
	);
	const settle = (ms = 40) =>
		act(async () => {
			await new Promise((resolve) => setTimeout(resolve, ms));
		});
	act(() => {
		tree = create(view());
	});
	const first = table().hosts;
	await settle();
	return {
		first,
		settle,
		store: (hosts: HubHost[]) => {
			stored = hosts;
		},
		change: async (hosts: HubHost[]) => {
			stored = hosts;
			read();
			act(() => tree?.update(view()));
			await settle();
		},
	};
}

it("shows the devices at once, and one that is added while the page is open", async () => {
	const t = await open();
	expect(t.first).toEqual([nas]);
	await t.change([nas, box]);
	expect(table().hosts.map(({ id }) => id)).toEqual(["box", "nas"]);
	await t.change([box]);
	expect(table().hosts.map(({ id }) => id)).toEqual(["box"]);
});

it("keeps a saved kind, and takes one back that was refused, with the reason", async () => {
	const t = await open();
	save.mockImplementation(async (_id, role) => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		t.store([{ ...nas, role }]);
		return "job";
	});
	act(() => {
		table().onRoleChange?.(nas, "Server");
	});
	await t.settle(5);
	// Shown before the server has answered.
	expect(table().hosts[0].role).toBe("Server");
	expect(table().undoRoleIds?.has("nas")).toBe(false);
	await t.settle();
	expect(table().hosts[0].role).toBe("Server");
	expect(table().undoRoleIds?.has("nas")).toBe(true);

	save.mockRejectedValue(new KindProblem("This device has changed meanwhile."));
	act(() => {
		table().onRoleChange?.(nas, "TV");
	});
	await t.settle();
	expect(table().hosts[0].role).toBe("Server");
	expect(tree?.root.findByType("output").children).toEqual([
		"This device has changed meanwhile.",
	]);
});

it("offers no change to somebody who may not make one", async () => {
	await open(false);
	expect(table().hosts).toMatchObject([nas]);
	expect(table().onRoleChange).toBeUndefined();
	expect(table().onUndoRole).toBeUndefined();
});
