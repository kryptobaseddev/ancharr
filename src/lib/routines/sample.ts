import type { Provider } from "#/lib/adapters/providers";

/**
 * Example connection readings for the sample dashboard only. They exist so the
 * sample briefing runs the same routines as a real hub; nothing is contacted.
 */
export function sampleProviders(now: Date): Provider[] {
	const at = (minutes: number) =>
		new Date(now.getTime() - minutes * 60_000).toISOString();
	return [
		{
			id: "sample-nas",
			driver: "synology",
			name: "Example NAS",
			baseUrl: "https://nas.example.test",
			updatedAt: at(5),
			schedule: { intervalMinutes: 15, nextAt: at(-10), failures: 0 },
			reading: {
				ok: true,
				checkedAt: at(5),
				detail: "Example reading",
				trigger: "scheduled",
				items: [
					{
						id: "sample:storage:media",
						name: "Media pool",
						kind: "drive",
						status: "Normal",
						progress: 91,
						labels: { type: "storage" },
					},
					{
						id: "sample:storage:backup",
						name: "Backup pool",
						kind: "drive",
						status: "Normal",
						progress: 48,
						labels: { type: "storage" },
					},
				],
			},
		},
		{
			id: "sample-docker",
			driver: "docker",
			name: "Example Docker",
			baseUrl: "https://docker.example.test",
			updatedAt: at(5),
			schedule: { intervalMinutes: 15, nextAt: at(-10), failures: 0 },
			reading: {
				ok: true,
				checkedAt: at(5),
				detail: "Example reading",
				trigger: "scheduled",
				items: [
					{
						id: "sample:container:plex",
						name: "plex",
						kind: "container",
						status: "running",
					},
					{
						id: "sample:container:bazarr",
						name: "bazarr",
						kind: "container",
						status: "exited",
					},
				],
			},
		},
		{
			id: "sample-sabnzbd",
			driver: "sabnzbd",
			name: "Example SABnzbd",
			baseUrl: "https://sab.example.test",
			updatedAt: at(5),
			reading: {
				ok: true,
				checkedAt: at(5),
				detail: "Example reading",
				items: [
					{
						id: "sample:transfer:1",
						name: "Example.Show.S02E04",
						kind: "transfer",
						status: "Stalled",
						progress: 37,
					},
				],
			},
		},
	];
}
