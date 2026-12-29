import type { QueryClient } from "@tanstack/query-core";
import { queryCollectionOptions } from "@tanstack/query-db-collection";
import {
	collectionOptions,
	DbClient,
	DbProvider,
	eq,
	useDbClient,
	useLiveQuery,
} from "@tanstack/react-db";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import { useOnlineStatus } from "#/lib/offline-status";
import type { HubHost, HubService } from "./hub-data";
import { InventoryTable } from "./inventory-table";
import { KindProblem, saveKind, undoKind } from "./kind-choice";

export const deviceCollectionQueryKey = (userId: string) =>
	["workspace-archive", userId, "db", "devices"] as const;

/** One account-scoped Query-backed device collection with approved kind writes. */
export function deviceCollection(
	userId: string,
	onSaved: () => Promise<void>,
	setJobs: (
		update: (jobs: Record<string, string>) => Record<string, string>,
	) => void,
) {
	return collectionOptions(`devices:${userId}`, (client) =>
		queryCollectionOptions<HubHost>({
			id: `devices:${userId}`,
			queryKey: deviceCollectionQueryKey(userId),
			queryClient: client.requireDependency<QueryClient>("queryClient"),
			queryFn: async () => {
				const result = await client
					.requireDependency<QueryClient>("queryClient")
					.query(workspaceSnapshotQuery(userId));
				return result.archive.inventory.hosts ?? [];
			},
			getKey: (host) => host.id,
			onUpdate: async ({ transaction, collection }) => {
				for (const mutation of transaction.mutations) {
					if (typeof mutation.changes.role !== "string")
						throw new Error("Only device kind changes are supported");
					const job = await saveKind(
						mutation.original.id,
						mutation.changes.role,
					);
					setJobs((jobs) => ({ ...jobs, [mutation.original.id]: job }));
				}
				// The collection reads the workspace, so that has to be read again first.
				await onSaved().catch(() => undefined);
				await collection.utils.refetch();
			},
		}),
	);
}

type Props = {
	userId: string;
	/** The devices the rest of the page shows now. */
	hosts: HubHost[];
	/** Only administrators may change a kind. */
	canEdit: boolean;
	services: HubService[];
	selectDevice: (host: HubHost) => void;
	selectService: (service: HubService) => void;
	onSaved: () => Promise<void>;
};

function DeviceCollectionView(props: Props) {
	const { userId, services, selectDevice, selectService, onSaved, canEdit } =
		props;
	const online = useOnlineStatus();
	const effectiveCanEdit = canEdit && online;
	const [kind, setKind] = useState("all");
	const [notice, setNotice] = useState("");
	const [jobs, setJobs] = useState<Record<string, string>>({});
	const descriptor = useMemo(
		() => deviceCollection(userId, onSaved, setJobs),
		[userId, onSaved],
	);
	const collection = useDbClient().collection(descriptor);
	// Whatever changes the workspace, such as a scan or an added device, changes this list too.
	// biome-ignore lint/correctness/useExhaustiveDependencies: new devices are the reason to read again
	useEffect(() => {
		void collection.utils.refetch().catch(() => undefined);
	}, [collection, props.hosts]);
	const { data } = useLiveQuery({
		query: (q) =>
			kind === "all"
				? q.from({ host: descriptor }).orderBy(({ host }) => host.name, "asc")
				: q
						.from({ host: descriptor })
						.where(({ host }) => eq(host.role, kind))
						.orderBy(({ host }) => host.name, "asc"),
	});

	// Until the collection has read them, or when it cannot, the page's own devices count.
	const hosts = data && collection.size ? data : props.hosts;
	const kinds = [...new Set(props.hosts.map(({ role }) => role))].sort();
	const say = (error: unknown, otherwise: string) =>
		setNotice((error instanceof KindProblem && error.text) || otherwise);

	async function changeKind(host: HubHost, role: string) {
		setNotice("");
		try {
			const transaction = collection.update(host.id, (draft) => {
				draft.role = role;
			});
			await transaction.when("settled");
			setNotice(`Saved kind for ${host.name}.`);
		} catch (error) {
			say(
				error,
				`Could not save kind for ${host.name}. The change was rolled back.`,
			);
		}
	}

	async function undo(host: HubHost) {
		const job = jobs[host.id];
		if (!job) return;
		setNotice("");
		try {
			const problem = await undoKind(job, onSaved);
			if (problem) {
				setNotice(problem);
				return;
			}
			await collection.utils.refetch();
			setJobs((current) => {
				const next = { ...current };
				delete next[host.id];
				return next;
			});
			setNotice(`Restored the previous kind for ${host.name}.`);
		} catch (error) {
			say(error, `Could not undo the kind change for ${host.name}.`);
		}
	}

	return (
		<div className="space-y-3">
			<label className="hub-caption flex max-w-md flex-col gap-1">
				Filter devices by kind
				<select
					className="h-11 rounded-md border bg-card px-3 text-sm text-foreground"
					value={kind}
					onChange={(event) => setKind(event.target.value)}
				>
					<option value="all">All kinds</option>
					{kinds.map((item) => (
						<option value={item} key={item}>
							{item}
						</option>
					))}
				</select>
			</label>
			<output
				className="block text-sm text-primary empty:hidden"
				aria-live="polite"
			>
				{notice}
			</output>
			<InventoryTable
				hosts={hosts}
				services={services}
				selectDevice={selectDevice}
				selectService={selectService}
				{...(effectiveCanEdit && {
					onRoleChange: changeKind,
					onUndoRole: undo,
					undoRoleIds: new Set(Object.keys(jobs)),
				})}
			/>
		</div>
	);
}

/** Lazy Devices-only DB surface; each account gets a fresh client and cleans the old one. */
export function DeviceInventoryDb(props: Props) {
	const queryClient = useQueryClient();
	const client = useMemo(() => {
		if (!props.userId) throw new Error("Device collection requires an account");
		return new DbClient({ queryClient });
	}, [queryClient, props.userId]);
	const used = useRef<DbClient>(null);
	useEffect(() => {
		used.current = client;
		return () => {
			used.current = null;
			// Strict Mode mounts again at once with the same client, which must keep its devices.
			queueMicrotask(() => {
				if (used.current !== client)
					void client.cleanup().catch(() => undefined);
			});
		};
	}, [client]);
	return (
		<DbProvider client={client}>
			<DeviceCollectionView key={props.userId} {...props} />
		</DbProvider>
	);
}
