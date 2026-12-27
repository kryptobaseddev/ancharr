import { queryOptions } from "@tanstack/react-query";
import type { Catalog } from "#/components/action-journal";
import type { AISettings } from "#/lib/ai/settings";
import { sessionRequest } from "#/lib/owner-request";

const settingsPath = "/api/ai/settings";
const actionsPath = "/api/actions";

export const hubAiQueryKey = (userId: string) => ["hub-ai", userId] as const;
export const hubAiSettingsQueryKey = (userId: string) =>
	[...hubAiQueryKey(userId), "settings"] as const;
export const actionCatalogQueryKey = (userId: string) =>
	[...hubAiQueryKey(userId), "actions"] as const;

export function hubAiSettingsQuery(userId: string) {
	return queryOptions({
		queryKey: hubAiSettingsQueryKey(userId),
		queryFn: ({ signal }) =>
			sessionRequest<AISettings>(settingsPath, undefined, signal),
		staleTime: 30_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
}

export function actionCatalogQuery(userId: string) {
	return queryOptions({
		queryKey: actionCatalogQueryKey(userId),
		queryFn: ({ signal }) =>
			sessionRequest<Catalog>(actionsPath, undefined, signal),
		staleTime: 30_000,
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
		retry: false,
	});
}
