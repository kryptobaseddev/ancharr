import { Activity, Download, Pause, Play } from "lucide-react";
import { type Inspect, Meter } from "./hub-panels";
import { Button } from "./ui/button";

const streams = [
	{
		name: "Dune: Part Two",
		room: "Living room",
		app: "Plex",
		quality: "4K",
		percent: 61,
	},
	{
		name: "Severance",
		room: "Bedroom",
		app: "Jellyfin",
		quality: "HD",
		percent: 37,
	},
];

export const downloads = [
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
];

export function NowPlaying({
	inspect,
	open,
}: {
	inspect: Inspect;
	open?: () => void;
}) {
	return (
		<section className="hub-playing">
			<header className="flex items-center justify-between">
				<h2 className="hub-heading">Now playing</h2>
				{open && (
					<button type="button" className="hub-link" onClick={open}>
						<span className="md:hidden">Media</span>
						<span className="hidden md:inline">Open media</span>
					</button>
				)}
			</header>
			<div className="hub-list">
				{streams.map((s, i) => {
					const color = i ? "var(--ancharr-purple)" : "var(--ancharr-warning)";
					return (
						<button
							key={s.name}
							type="button"
							className="hub-row"
							onClick={() =>
								inspect(s.name, [
									["Player", s.app],
									["Room", s.room],
									["Quality", s.quality],
									["Progress", `${s.percent}%`],
								])
							}
						>
							<span className="hub-icon" style={{ color }}>
								<Play aria-hidden />
							</span>
							<span className="min-w-0 grow">
								<strong>{s.name}</strong>
								<span className="hub-caption block truncate">
									{s.room}　·　{s.app}
									<span className="md:hidden">　·　{s.quality}</span>
								</span>
							</span>
							<Activity
								className="size-4 md:hidden"
								style={{ color }}
								aria-hidden
							/>
							<span className="hidden w-[46%] items-center gap-4 text-sm text-(--ancharr-secondary) md:flex">
								<Meter percent={s.percent} color={color} />
								{s.percent}%
							</span>
						</button>
					);
				})}
			</div>
		</section>
	);
}

export function Queue({
	paused,
	toggle,
	open,
	approved,
	inspect,
}: {
	paused: string[];
	toggle: (item: string) => void;
	open?: () => void;
	approved: boolean;
	inspect: Inspect;
}) {
	const rows = approved
		? [
				...downloads,
				{
					name: "North Shore",
					app: "SABnzbd",
					manager: "Sonarr",
					percent: 0,
					minutes: 0,
				},
			]
		: downloads;
	return (
		<section className="hub-queue">
			<header className="flex items-center justify-between">
				<h2 className="hub-heading">{open ? "Downloads" : "Transfer queue"}</h2>
				{open && (
					<button type="button" className="hub-link md:hidden" onClick={open}>
						{rows.length} in queue
					</button>
				)}
				<span className="hub-caption hidden md:block">
					{rows.length} {rows.length === 1 ? "item" : "items"}
				</span>
			</header>
			<div className="hub-list">
				<div className="queue-line queue-head">
					<span>Title</span>
					<span>Client</span>
					<span>Progress</span>
					<span>Time left</span>
					<span>Action</span>
				</div>
				{rows.map((job, i) => {
					const stopped = paused.includes(job.name);
					const color = stopped
						? "var(--ancharr-warning)"
						: i % 2
							? "var(--primary)"
							: "var(--ancharr-blue)";
					const remaining = stopped
						? "Paused"
						: job.percent
							? `${job.minutes} min`
							: "Queued";
					return (
						<div className="queue-line" key={job.name}>
							<button
								type="button"
								className="hub-row"
								onClick={() =>
									inspect(job.name, [
										["Client", job.app],
										["Manager", job.manager],
										["Progress", `${job.percent}%`],
										["Remaining", remaining],
									])
								}
							>
								<span
									className="hub-icon hidden md:grid"
									style={{
										color: i ? "var(--ancharr-blue)" : "var(--primary)",
									}}
								>
									<Download aria-hidden />
								</span>
								<span>
									<strong>{job.name}</strong>
									<span className="hub-caption block md:hidden">
										{job.app}　·　{job.manager}
									</span>
								</span>
							</button>
							<span className="hidden md:block">{job.app}</span>
							<div className="queue-progress">
								<Meter percent={job.percent} color={color} />
								<span>{job.percent}%</span>
							</div>
							<span className={stopped ? "text-(--ancharr-warning)" : ""}>
								{remaining}
								{!stopped && job.percent > 0 && (
									<span className="md:hidden"> left</span>
								)}
							</span>
							{open ? (
								<button type="button" onClick={open} className="hub-link">
									View queue
								</button>
							) : (
								<Button
									variant="secondary"
									className="min-h-11"
									onClick={() => toggle(job.name)}
									aria-label={`${stopped ? "Resume" : "Pause"} ${job.name}`}
								>
									{stopped ? <Play aria-hidden /> : <Pause aria-hidden />}
									<span className="hidden sm:inline">
										{stopped ? "Resume" : "Pause"}
									</span>
								</Button>
							)}
						</div>
					);
				})}
			</div>
		</section>
	);
}

export function RequestReview({
	approved,
	approve,
	open,
}: {
	approved: boolean;
	approve: () => void;
	open: () => void;
}) {
	return (
		<section className="hub-card space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="hub-heading">North Shore</h2>
				<span className="hub-status">
					{approved ? "Approved" : "Awaiting review"}
				</span>
			</div>
			<p className="text-sm text-(--ancharr-secondary)">
				Series · Season 1 · HD 1080p
			</p>
			<p>
				{approved
					? "Added to the sample queue."
					: "Approve this example request to add the season to the sample queue."}
			</p>
			<Button className="h-11" onClick={approved ? open : approve}>
				{approved ? "Open queue" : "Approve request"}
			</Button>
		</section>
	);
}
