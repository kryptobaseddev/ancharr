import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient } from "@tanstack/query-core";
import { DbClient, eq, queryOnce } from "@tanstack/react-db";
import { beforeEach, expect, it, vi } from "vitest";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import { removeWorkspaceQueries } from "./hub";
import type { HubHost } from "./hub-data";

const save = vi.hoisted(() => vi.fn());
const undo = vi.hoisted(() => vi.fn());
vi.mock("./kind-choice", () => ({ saveKind: save, undoKind: undo }));

import {
	deviceCollection,
	deviceCollectionQueryKey,
} from "./device-inventory-db";

const hosts: HubHost[] = [
	{
		id: "nas",
		name: "Media NAS",
		role: "Storage and Docker",
		ip: "192.0.2.42",
	},
	{
		id: "laptop",
		name: "Owner laptop",
		role: "Computer",
		ip: "192.0.2.50",
	},
];

function fixture(onSaved: () => Promise<void> = async () => undefined) {
	const queryClient = new QueryClient();
	queryClient.setQueryData(workspaceSnapshotQuery("owner").queryKey, {
		userId: "owner",
		archive: { version: 1, inventory: { hosts }, facts: [] },
	});
	const client = new DbClient({ queryClient });
	let jobs: Record<string, string> = {};
	const descriptor = deviceCollection("owner", onSaved, (update) => {
		jobs = update(jobs);
	});
	const collection = client.collection(descriptor);
	return { queryClient, client, descriptor, collection, jobs: () => jobs };
}

beforeEach(() => {
	vi.clearAllMocks();
	save.mockResolvedValue("job-1");
	undo.mockResolvedValue(null);
});

it("preloads and live-filters one account's devices, then removes its collection on sign-out", async () => {
	const { queryClient, client, collection } = fixture();
	await collection.preload();
	const rows = await queryOnce((q) =>
		q.from({ host: collection }).where(({ host }) => eq(host.role, "Computer")),
	);
	expect(rows.map((row) => row.name)).toEqual(["Owner laptop"]);
	queryClient.setQueryData(deviceCollectionQueryKey("owner"), hosts);
	queryClient.setQueryData(deviceCollectionQueryKey("other"), hosts);
	await removeWorkspaceQueries(queryClient, "owner");
	expect(
		queryClient.getQueryData(deviceCollectionQueryKey("owner")),
	).toBeUndefined();
	expect(queryClient.getQueryData(deviceCollectionQueryKey("other"))).toEqual(
		hosts,
	);
	await client.cleanup();
});

it("applies an optimistic kind change and keeps the approved server truth", async () => {
	const { queryClient, client, collection, jobs } = fixture();
	await collection.preload();
	save.mockImplementation(async (id: string, role: string) => {
		queryClient.setQueryData(workspaceSnapshotQuery("owner").queryKey, {
			userId: "owner",
			archive: {
				version: 1,
				inventory: {
					hosts: hosts.map((host) =>
						host.id === id ? { ...host, role } : host,
					),
				},
				facts: [],
			},
		});
		return "job-1";
	});
	const transaction = collection.update("nas", (draft) => {
		draft.role = "NAS";
	});
	await transaction.when("settled");
	expect(save).toHaveBeenCalledWith("nas", "NAS");
	expect(collection.get("nas")?.role).toBe("NAS");
	expect(jobs()).toEqual({ nas: "job-1" });
	await client.cleanup();
});

it("loads parent server truth before refreshing the collection", async () => {
	const { queryClient, client, collection } = fixture(async () => {
		queryClient.setQueryData(workspaceSnapshotQuery("owner").queryKey, {
			userId: "owner",
			archive: {
				version: 1,
				inventory: {
					hosts: hosts.map((host) =>
						host.id === "nas" ? { ...host, role: "NAS" } : host,
					),
				},
				facts: [],
			},
		});
	});
	await collection.preload();
	const transaction = collection.update("nas", (draft) => {
		draft.role = "NAS";
	});
	await transaction.when("settled");
	expect(collection.get("nas")?.role).toBe("NAS");
	await client.cleanup();
});

it("rolls back an optimistic kind change when approval fails", async () => {
	const { client, collection } = fixture();
	await collection.preload();
	save.mockRejectedValueOnce(new Error("Approval failed"));
	const transaction = collection.update("nas", (draft) => {
		draft.role = "NAS";
	});
	await expect(transaction.when("settled")).rejects.toThrow("Approval failed");
	expect(collection.get("nas")?.role).toBe("Storage and Docker");
	await client.cleanup();
});

it("includes accessible kind editing and undo controls", () => {
	const source = readFileSync(
		resolve(process.cwd(), "src/components/inventory-table.tsx"),
		"utf8",
	);
	expect(source).toMatch(/aria-label=\{`Kind for \$\{row\.original\.name\}`\}/);
	expect(source).toContain("Undo kind");
	expect(source).toContain("homeKinds.includes");
});
