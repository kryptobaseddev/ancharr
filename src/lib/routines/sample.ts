import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";

/** How full the example NAS pool is. The storage card and the sample briefing both read it. */
export const samplePoolUsage = {
	progress: 58,
	labels: {
		type: "storage",
		usedBytes: "18400000000000",
		totalBytes: "32000000000000",
	},
} satisfies Partial<ReadingItem>;

/** Every example service runs: what its tile says and what Docker reports for its container. */
export const sampleServiceState = {
	label: "Online",
	container: "running",
} as const;

/** The example queue. The Downloads views and the sample briefing both read it. */
export const sampleDownloads = [
	{
		name: "Planet Earth III",
		app: "SABnzbd",
		manager: "Sonarr",
		percent: 72,
		minutes: 12,
	},
	{
		name: "The Wild Robot",
		app: "qBittorrent",
		manager: "Radarr",
		percent: 38,
		minutes: 28,
	},
] as const;

/**
 * Example connection readings for the sample dashboard only. They exist so the
 * sample briefing runs the same routines as a real hub; nothing is contacted.
 * They are derived from the example inventory, pool and queue the hub shows, so
 * the briefing cannot tell of a state that no other view has.
 */
export function sampleProviders(
	{ inventory }: KnowledgeArchive,
	now: Date,
): Provider[] {
	const at = (minutes: number) =>
		new Date(now.getTime() - minutes * 60_000).toISOString();
	const connection = (
		driver: Provider["driver"],
		name: string,
		items: ReadingItem[],
	): Provider => ({
		id: `sample-${driver}`,
		driver,
		name: `Example ${name}`,
		baseUrl: `https://${driver}.example.test`,
		updatedAt: at(5),
		schedule: { intervalMinutes: 15, nextAt: at(-10), failures: 0 },
		reading: {
			ok: true,
			checkedAt: at(5),
			detail: "Example reading",
			trigger: "scheduled",
			items,
		},
	});
	const volume = inventory.hosts?.find(({ id }) => id === "nas")?.volumes?.[0];
	const transfers = (app: (typeof sampleDownloads)[number]["app"]) =>
		sampleDownloads
			.filter((job) => job.app === app)
			.map(
				({ name, percent }): ReadingItem => ({
					id: `sample:transfer:${name}`,
					name,
					kind: "transfer",
					status: "Downloading",
					progress: percent,
				}),
			);
	return [
		connection(
			"synology",
			"NAS",
			volume
				? [
						{
							id: "sample:storage:media",
							name: `${volume.name} pool`,
							kind: "drive",
							status: volume.state ?? "unknown",
							...samplePoolUsage,
						},
					]
				: [],
		),
		connection(
			"docker",
			"Docker",
			(inventory.services ?? []).flatMap(({ container }): ReadingItem[] =>
				container
					? [
							{
								id: `sample:container:${container}`,
								name: container,
								kind: "container",
								status: sampleServiceState.container,
							},
						]
					: [],
			),
		),
		connection("sabnzbd", "SABnzbd", transfers("SABnzbd")),
		connection("qbittorrent", "qBittorrent", transfers("qBittorrent")),
	];
}
