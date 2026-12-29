import { QueryClient } from "@tanstack/query-core";
import { DbClient } from "@tanstack/react-db";
import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import { DeviceInventoryDb } from "./device-inventory-db";
import type { HubHost } from "./hub-data";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
	vi.restoreAllMocks();
});

it("cleans the old account client on switch and unmount", async () => {
	const queryClient = new QueryClient();
	const hosts: HubHost[] = [
		{ id: "nas", name: "Media NAS", role: "NAS", ip: "192.0.2.42" },
	];
	for (const userId of ["owner", "other"])
		queryClient.setQueryData(workspaceSnapshotQuery(userId).queryKey, {
			userId,
			archive: { version: 1, inventory: { hosts }, facts: [] },
		});
	const cleanup = vi.spyOn(DbClient.prototype, "cleanup");
	const opened = vi.spyOn(DbClient.prototype, "collection");
	const props = {
		hosts,
		canEdit: true,
		services: [],
		selectDevice: () => undefined,
		selectService: () => undefined,
		onSaved: async () => undefined,
	};
	const view = (userId: string) => (
		<QueryClientProvider client={queryClient}>
			<DeviceInventoryDb userId={userId} {...props} />
		</QueryClientProvider>
	);
	let tree: ReactTestRenderer;
	await act(async () => {
		tree = create(view("owner"));
	});
	expect(cleanup).not.toHaveBeenCalled();
	const owners = opened.mock.results[0]?.value;
	await act(async () => {
		await vi.waitFor(() => expect(owners.size).toBe(1));
	});
	await act(async () => {
		tree.update(view("other"));
	});
	expect(cleanup).toHaveBeenCalledTimes(1);
	await vi.waitFor(() => expect(owners.size).toBe(0));
	expect(owners.status).toBe("cleaned-up");
	await act(async () => tree.unmount());
	expect(cleanup).toHaveBeenCalledTimes(2);
});

it("keeps its devices when Strict Mode mounts it twice", async () => {
	const queryClient = new QueryClient();
	const hosts: HubHost[] = [
		{ id: "nas", name: "Media NAS", role: "NAS", ip: "192.0.2.42" },
	];
	queryClient.setQueryData(workspaceSnapshotQuery("owner").queryKey, {
		userId: "owner",
		archive: { version: 1, inventory: { hosts }, facts: [] },
	});
	const cleanup = vi.spyOn(DbClient.prototype, "cleanup");
	const opened = vi.spyOn(DbClient.prototype, "collection");
	const view = () => (
		<StrictMode>
			<QueryClientProvider client={queryClient}>
				<DeviceInventoryDb
					userId="owner"
					hosts={hosts}
					canEdit
					services={[]}
					selectDevice={() => undefined}
					selectService={() => undefined}
					onSaved={async () => undefined}
				/>
			</QueryClientProvider>
		</StrictMode>
	);
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(view());
	});
	await act(async () => tree.update(view()));
	expect(cleanup).not.toHaveBeenCalled();
	const devices = opened.mock.results.at(-1)?.value;
	await act(async () => {
		await vi.waitFor(() => expect(devices.size).toBe(1));
	});
	await act(async () => tree.unmount());
	expect(cleanup).toHaveBeenCalled();
});
