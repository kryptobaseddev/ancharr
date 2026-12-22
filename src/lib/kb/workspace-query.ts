import { queryOptions } from "@tanstack/react-query";
import { parseKnowledgeArchive } from "#/lib/kb/archive";

export class WorkspaceUnauthorizedError extends Error {
	constructor() {
		super("Workspace session expired");
		this.name = "WorkspaceUnauthorizedError";
	}
}

export function workspaceSnapshotQuery(userId: string) {
	return queryOptions({
		queryKey: ["workspace-archive", userId] as const,
		queryFn: async ({ signal }) => {
			const response = await fetch("/api/kb?format=workspace", {
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
				signal,
			});
			if (response.status === 401) throw new WorkspaceUnauthorizedError();
			if (!response.ok) throw new Error("Workspace unavailable");
			return {
				userId,
				archive: parseKnowledgeArchive(await response.json()),
			};
		},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
}
