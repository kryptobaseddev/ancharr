import type { Provider } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isBehindProxy } from "#/lib/kb/named-service";
import type { PushNews } from "#/lib/push";
import type { Finding, FindingSubject, Severity } from "#/lib/routines/catalog";
import { addressesOf, type Drift } from "./drift";
import type { Conclusion } from "./topology.server";
import {
	type CuratorJob,
	placed,
	type Stalled,
	sentence,
	thresholds,
} from "./types";

/**
 * The curator's workflows, from what was seen to what the owner reads. Pure. Each problem says
 * whether it is worth interrupting someone for and what it already explains, so a device that is
 * down is one finding and not one for each of its services.
 */

export interface Problem {
	finding: Finding;
	/** Told at once, and what the push says. Everything else waits for the summary. */
	urgent: PushNews | null;
	/** It begins and ends, and the summary says both. `over` is the second of the two. */
	over?: string;
	/** `over` claims that these answer again, so one of them must really have done so. */
	proof?:
		| { hostId: string }
		| { serviceId: string }
		/** An app behind a proxy, whose own answer counts and not that of the proxy. */
		| { appId: string }
		| { ips: string[] }
		| { finished: true };
	/** Its name, when this is something that stopped answering. */
	outage?: string;
	/** The address of what stopped answering, and when it first missed an answer. */
	ip?: string;
	since?: string;
	/** Connections ("provider:<id>") and reading items ("item:<id>") this problem explains. */
	covers: string[];
}

const stalledDetail: Record<Stalled, (time: string) => string> = {
	all: (time) =>
		`No check of your devices has finished for ${time}. How they are is unknown.`,
	check: (time) =>
		`No full check of your devices has finished for ${time}. Only those that are always on are still asked for a sign of life.`,
	heartbeat: (time) =>
		`The short check of devices that are always on has not finished for ${time}. Only the full check still runs, so an outage is noticed late.`,
};

export interface WorkflowInput {
	now: Date;
	archive: KnowledgeArchive;
	providers: readonly Provider[];
	drift: readonly Drift[];
	lastLook: Date | null;
	/** Ancharr cannot reach most devices it knows, since when, and how the router came into it. */
	cutOff: { since: string; ips: string[]; router: boolean } | null;
	/** Checks that did not finish, and the last one that did. */
	/** `stalled`: what has not finished for that long, whatever the reason. */
	unfinished: { looks: number; since: string; stalled?: Stalled } | null;
	/** A setup run is at work, so questions wait until it is done. */
	setup?: boolean;
	/** What the search for a silent device at other addresses came to, as a sentence or nothing. */
	searchNote: (since: string) => string;
	/** New devices beyond the day's limit. */
	moreNew: number;
	/** Conclusions two passes in a row agreed on. */
	conclusions: readonly Conclusion[];
	forecasts: readonly Forecast[];
	stoppedBackups: readonly StoppedBackup[];
	lateBackups: readonly LateBackup[];
	/** Recorded devices no look has ever had an answer from. */
	neverSeen: readonly string[];
	/** Connections to a silent address that no recorded device has. */
	leftBehind: readonly { id: string; name: string; ip: string }[];
	/** Devices recorded and certificate keys changed lately. */
	recent: readonly { key: string; text: string }[];
}

const day = 24 * 60 * 60_000;

function duration(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	const [n, unit] =
		minutes < 90
			? [minutes, "minute"]
			: minutes < 48 * 60
				? [Math.round(minutes / 60), "hour"]
				: [Math.round(minutes / 1440), "day"];
	return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function some(names: readonly string[], limit = 4): string {
	const shown = names.slice(0, limit).join(", ");
	return names.length > limit
		? `${shown} and ${names.length - limit} more`
		: shown;
}

/** The host part of a saved connection's address. */
export function originOf(provider: Pick<Provider, "baseUrl" | "address">) {
	try {
		const { hostname, port, protocol } = new URL(provider.baseUrl);
		return {
			// A connection by name goes to one pinned address.
			ip: provider.address ?? hostname,
			port: Number(port) || (protocol === "https:" ? 443 : 80),
		};
	} catch {
		return null;
	}
}

/** Recorded devices that a saved connection uses. */
export function connectedHosts(
	archive: KnowledgeArchive,
	providers: readonly Provider[],
): Set<string> {
	const ips = new Set(providers.map((provider) => originOf(provider)?.ip));
	return new Set(
		(archive.inventory.hosts ?? [])
			.filter((host) => addressesOf(host).some((ip) => ips.has(ip)))
			.map(({ id }) => id),
	);
}

/** More new devices than this are one finding. */
const maxListed = 3;

const quoted = ({ names }: Conclusion) =>
	names.length
		? ` Name: ${some(
				names.map(({ text }) => `"${text.slice(0, 80)}"`),
				2,
			)}.`
		: "";

const newsOf = ({ topic, code }: Conclusion): PushNews =>
	code === "certificate-ended"
		? "certificate-expired"
		: topic === "certificate"
			? "certificate"
			: "route";

const topicNames: Record<string, string> = {
	route: "Route",
	certificate: "Certificate",
	dns: "DNS",
	"split-dns": "DNS",
	tailscale: "Tailscale",
};

export function findProblems(input: WorkflowInput): Problem[] {
	const { now, archive, providers, drift } = input;
	const hosts = new Map((archive.inventory.hosts ?? []).map((h) => [h.id, h]));
	const services = archive.inventory.services ?? [];
	const source = input.lastLook
		? `Network look at ${input.lastLook.toISOString()}`
		: "Network look";
	const out: Problem[] = [];
	function add(
		routine: CuratorJob,
		code: string,
		severity: Severity,
		subject: FindingSubject,
		text: { title: string; detail: string; ask: string; source?: string },
		more: Partial<Omit<Problem, "finding">> = {},
	) {
		out.push({
			urgent: null,
			covers: [],
			...more,
			finding: {
				fingerprint: `${routine}:${subject.type}:${subject.id}:${code}`,
				routine,
				severity,
				subject,
				source,
				...text,
				title: sentence(text.title),
				detail: sentence(text.detail),
				ask: sentence(text.ask),
			},
		});
	}
	const connectionsAt = (ips: readonly string[], port?: number) =>
		providers.filter((provider) => {
			const origin = originOf(provider);
			return (
				origin &&
				ips.includes(origin.ip) &&
				(port === undefined || origin.port === port)
			);
		});
	const silentIps = new Set<string>();

	if (input.cutOff) {
		const title = "Ancharr cannot reach most of your devices";
		add(
			"device-check",
			"cut-off",
			"critical",
			{ type: "host", id: "ancharr", name: "Ancharr" },
			{
				title,
				detail: `${input.cutOff.router ? "The router and most devices that are usually on" : "All devices that are usually on"} have been silent for ${duration(now.getTime() - Date.parse(input.cutOff.since))}, so the cause is probably the network, the power or Ancharr's own connection. Until this is over, Ancharr cannot tell how single devices are.`,
				ask: "Ancharr suddenly cannot reach most of my devices. What should I check first?",
			},
			{
				urgent: "cut-off",
				over: "Ancharr can reach your devices again.",
				proof: { ips: input.cutOff.ips },
				covers: providers
					.filter((p) => /^[\d.]+$/.test(originOf(p)?.ip ?? ""))
					.map(({ id }) => `provider:${id}`),
			},
		);
	}

	if (input.unfinished && input.unfinished.looks >= thresholds.unfinishedLooks)
		add(
			"device-check",
			"unfinished",
			"critical",
			{ type: "host", id: "ancharr-checks", name: "Ancharr" },
			{
				title: "Ancharr could not finish its checks, so it may miss an outage",
				detail: input.unfinished.stalled
					? stalledDetail[input.unfinished.stalled](
							duration(now.getTime() - Date.parse(input.unfinished.since)),
						)
					: `Not one of the last ${input.unfinished.looks} checks finished, for ${duration(now.getTime() - Date.parse(input.unfinished.since))}. How the devices are that it did not reach is unknown.`,
				ask: "Ancharr cannot finish its device checks. What can slow them down, and what should I look at?",
			},
			{
				urgent: "unfinished",
				over: "Ancharr finishes its checks again.",
				proof: { finished: true },
			},
		);

	for (const d of input.cutOff ? [] : drift) {
		if (d.kind === "silent") {
			const host = hosts.get(d.hostId);
			// A laptop or television that is often off is not a problem.
			if (!host || !d.usuallyOn) continue;
			const ips = addressesOf(host);
			for (const ip of ips) silentIps.add(ip);
			const connections = connectionsAt(ips);
			const affected = [
				...new Set([
					...services
						// Behind a proxy only its address leads to them.
						.filter(
							(s) =>
								s.host === host.id || (isBehindProxy(s) && ips.includes(s.ip)),
						)
						.map((s) => s.name),
					...connections.map((c) => c.name),
				]),
			];
			if (d.maybeMoved === "sure") {
				// It is on: its key and one of its services are there.
				add(
					"device-check",
					"moving",
					"warning",
					{ type: "host", id: host.id, name: host.name },
					{
						title: `${host.name} seems to be moving to ${d.to}`,
						detail: `It stopped answering at ${d.ip}, and ${d.to} shows its certificate key and one of its services. Ancharr corrects the record once it has stayed there for half an hour.`,
						ask: `${placed(host.name, d.ip)} seems to have moved to ${d.to}. What else should I check?`,
					},
					{ covers: connections.map(({ id }) => `provider:${id}`) },
				);
				continue;
			}
			add(
				"device-check",
				"silent",
				"critical",
				{ type: "host", id: host.id, name: host.name },
				{
					title: `${host.name} is not answering`,
					detail: `No answer at ${d.ip} for ${duration(now.getTime() - Date.parse(d.since))}. It may be off, disconnected or blocked.${d.to ? ` It may be at ${d.to} now.` : input.searchNote(d.since)}${affected.length ? ` Also affected: ${some(affected)}.` : ""}`,
					ask: `${placed(host.name, d.ip)} stopped answering. What should I check, in order?`,
				},
				{
					urgent: "device",
					outage: host.name,
					ip: d.ip,
					since: d.since,
					over: `${host.name} answers again.`,
					proof: { hostId: host.id },
					covers: connections.map(({ id }) => `provider:${id}`),
				},
			);
		}
		if (d.kind === "service-down") {
			const service = services.find(({ id }) => id === d.serviceId);
			const host = d.hostId ? hosts.get(d.hostId) : undefined;
			if (!service || !d.usuallyOn) continue;
			const affected = services.flatMap(({ id, name }) =>
				d.also.includes(id) ? [name] : [],
			);
			add(
				"device-check",
				"down",
				"critical",
				{ type: "service", id: service.id, name: service.name },
				{
					title: `${service.name} is not answering`,
					detail: `${host?.name ?? d.ip} answers, but port ${d.port} has not for ${duration(now.getTime() - Date.parse(d.since))}.${affected.length ? ` Also affected: ${some(affected)}.` : ""}`,
					ask: `${service.name.includes(d.ip) ? service.name : `${service.name} on ${host?.name ?? d.ip}, port ${d.port},`} stopped answering, while the device itself is up. What are the usual causes?`,
				},
				{
					urgent: "service",
					outage: service.name,
					ip: d.ip,
					since: d.since,
					over: `${service.name} answers again.`,
					proof: { serviceId: service.id },
					covers: connectionsAt([d.ip], d.port).map(
						({ id }) => `provider:${id}`,
					),
				},
			);
		}
		if (d.kind === "app-down") {
			const service = services.find(({ id }) => id === d.serviceId);
			if (!service || !d.usuallyOn) continue;
			add(
				"device-check",
				"app",
				"critical",
				{ type: "service", id: service.id, name: service.name },
				{
					title: `${service.name} is not answering`,
					detail: `The proxy at ${d.ip} answers, but for ${duration(now.getTime() - Date.parse(d.since))} it has said that it cannot reach the app behind ${d.name}.`,
					ask: `The proxy at ${d.ip} gives a gateway error for ${d.name}, so the app behind it seems to be down. What are the usual causes?`,
				},
				{
					urgent: "service",
					outage: service.name,
					ip: d.ip,
					since: d.since,
					over: `${service.name} answers again.`,
					proof: { appId: service.id },
				},
			);
		}
		if (d.kind === "moved") {
			const host = hosts.get(d.hostId);
			// Still here after the pass: the owner confirmed the record, so it is a question.
			if (host)
				add(
					"device-check",
					"moved",
					"warning",
					{ type: "host", id: host.id, name: host.name },
					{
						title: `${host.name} now answers at ${d.to}`,
						detail: `Its record still says ${d.from}. ${input.setup ? "Ancharr asks you about it once setup is done." : "The briefing has the question."}`,
						ask: `${placed(host.name, d.from)} moved to ${d.to}. What else refers to the old address?`,
					},
				);
		}
		if (d.kind === "unclear") {
			const host = hosts.get(d.hostId);
			if (host)
				add(
					"device-check",
					"unclear",
					"warning",
					{ type: "host", id: host.id, name: host.name },
					{
						title: `Ancharr could not tell where ${host.name} is`,
						detail: `Something else seems to answer at ${d.ip} now, and a device at ${d.to} has the same name and service. Without a certificate key that proves nothing, so the record is unchanged.`,
						ask: `${placed(host.name, d.ip)} may be at ${d.to} now. How do I find out which device is which?`,
					},
					{
						covers: connectionsAt(addressesOf(host)).map(
							({ id }) => `provider:${id}`,
						),
					},
				);
		}
		if (d.kind === "returned") {
			const host = hosts.get(d.hostId);
			if (host)
				add(
					"device-check",
					"returned",
					"info",
					{ type: "host", id: host.id, name: host.name },
					{
						title: `${host.name} is recorded as offline but answers`,
						detail: `It answers at ${d.ip}.`,
						ask: `${host.name} is recorded as offline but answers. Should I update the record?`,
					},
				);
		}
	}

	for (const c of input.cutOff ? [] : input.conclusions) {
		const connection = providers.find(
			({ id }) => id === c.subject.connectionId,
		);
		const ips = [
			c.subject.ip,
			hosts.get(c.subject.hostId ?? "")?.ip,
			connection && originOf(connection)?.ip,
		];
		// The device behind it is down: that is the notice, not each of its routes.
		if (ips.some((ip) => ip && silentIps.has(ip))) continue;
		const problem = c.severity === "problem";
		add(
			"device-check",
			c.code,
			problem ? "critical" : "warning",
			{ type: "service", id: c.id, name: topicNames[c.topic] ?? c.topic },
			{
				title: c.summary,
				detail: `${topicNames[c.topic] ?? c.topic} check.${quoted(c)}`,
				ask: `Ancharr reports: ${c.summary} How do I fix it?`,
				source: connection
					? `${connection.name} check at ${connection.reading?.checkedAt ?? "an unknown time"}`
					: source,
			},
			{
				urgent: problem ? newsOf(c) : null,
				over: `No longer reported: ${c.summary}`,
			},
		);
	}

	for (const f of input.forecasts)
		add(
			"device-check",
			"filling",
			"warning",
			{ type: "item", id: f.itemId, name: f.name },
			{
				title: `${f.name} fills up in about ${duration(f.daysLeft * day)}`,
				detail: `${f.used}% used, up ${f.grown} points in ${f.over} days · ${f.provider}`,
				ask: `${f.name} on ${f.provider} is ${f.used}% full and grows ${f.grown} points in ${f.over} days. What can I move or clean up?`,
				source: `${f.provider} check at ${f.checkedAt}`,
			},
			{ over: `${f.name} is no longer filling up soon.` },
		);

	for (const b of input.lateBackups) {
		const ago = duration(Date.parse(b.checkedAt) - Date.parse(b.lastSuccessAt));
		add(
			"device-check",
			`backup:${b.name}`,
			"warning",
			{ type: "provider", id: b.providerId, name: b.provider },
			{
				title: b.failed
					? `The last backup of ${b.provider} did not succeed`
					: `The last backup of ${b.provider} is too old`,
				detail: `${b.name}: at the last check, the last one that succeeded was ${ago} old.${b.usualMs ? ` It usually comes every ${duration(b.usualMs)}.` : ""}${b.failed ? " A later attempt did not end in a new backup." : ""}`,
				ask: `The last successful backup of ${b.provider} (${b.name}) was ${ago} old at the last check${b.failed ? ", and a later attempt did not succeed" : ""}. How do I find out why, and get it running again?`,
				source: `${b.provider} check at ${b.checkedAt}`,
			},
			{ over: `No backup problem is reported for ${b.provider} now.` },
		);
	}

	for (const b of input.stoppedBackups)
		add(
			"device-check",
			"backup-stopped",
			"warning",
			{ type: "item", id: b.itemId, name: b.name },
			{
				title:
					b.exit === null
						? `${b.name} is not running`
						: `${b.name} ended with error ${b.exit}`,
				detail: `Seen like this for ${duration(now.getTime() - Date.parse(b.since))}. Ancharr cannot see when the last backup finished, so check that one exists.`,
				ask: `My backup tool ${b.name} on ${b.provider} ${b.exit === null ? "is not running" : `ended with error ${b.exit}`}. How do I check when the last good backup was?`,
				source: `${b.provider} check at ${b.checkedAt}`,
			},
			{
				over: `${b.name} no longer shows that problem.`,
				covers: [`item:${b.itemId}`],
			},
		);

	const arrivals = input.recent.filter(({ key }) => key.startsWith("new:"));
	const listed = arrivals.length <= maxListed;
	if (!listed)
		add(
			"network-scan",
			"seen",
			"info",
			{ type: "host", id: "new-devices", name: "New devices" },
			{
				title: `${arrivals.length} new devices in the last week`,
				detail: `${some(
					arrivals.map(({ key }) => key.slice("new:".length)),
					8,
				)}. Recorded for you as unconfirmed.`,
				ask: "Many new devices appeared on my network this week. How do I find out what they are?",
			},
		);
	if (input.moreNew > 0)
		add(
			"network-scan",
			"more-new",
			"info",
			{ type: "host", id: "more-new-devices", name: "New devices" },
			{
				title: `${input.moreNew} more new devices are not recorded yet`,
				detail: `Ancharr records at most ${thresholds.newPerDay} new devices a day. If you did not add that many, find out what answers there.`,
				ask: "More new devices than usual answer on my network. What could that be?",
			},
		);

	for (const { key, text } of input.recent) {
		const isNew = key.startsWith("new:");
		if (isNew && !listed) continue;
		add(
			isNew ? "network-scan" : "device-check",
			"seen",
			"info",
			{ type: "host", id: key, name: isNew ? "New device" : "Certificate key" },
			{
				title: text,
				detail: isNew
					? "Recorded for you as unconfirmed. If it is not yours, find out what it is."
					: "Renewals do this too. If you replaced or renewed nothing, check the device.",
				ask: `${text} What could it be, and what should I check?`,
			},
		);
	}

	for (const { id, name, ip } of input.leftBehind)
		add(
			"device-check",
			"old-address",
			"warning",
			{ type: "provider", id, name },
			{
				title: `${name} still connects to an address nothing uses`,
				detail: `No recorded device has ${ip} any more, and nothing answers there. Ancharr never takes a saved key to another address by itself. If the device moved, open Connections, check its new address and enter the key again.`,
				ask: `My ${name} connection still uses ${ip}, where nothing answers. How do I check where that device is now?`,
			},
			{ covers: [`provider:${id}`] },
		);

	if (input.neverSeen.length)
		add(
			"knowledge-upkeep",
			"never-seen",
			"info",
			{ type: "host", id: "never-seen", name: "Unanswered devices" },
			{
				title: `${input.neverSeen.length} recorded device${input.neverSeen.length === 1 ? " has" : "s have"} never answered Ancharr`,
				detail: `${some(input.neverSeen)}. They may block it, or no longer exist.`,
				ask: `These recorded devices never answered: ${some(input.neverSeen, 8)}. How do I find out whether they still exist?`,
			},
		);
	return out;
}

/** When something went down lately, and whether it is down now, by finding. */
export type OutageHistory = Record<
	string,
	{ name: string; downs: string[]; open: boolean; proof?: Problem["proof"] }
>;

/**
 * Something that goes down again and again is one problem, "unstable", until it has kept steady for
 * a day. `replaced` names the findings it stands for.
 */
export function trackOutages(
	history: OutageHistory,
	problems: readonly Problem[],
	now: Date,
): { history: OutageHistory; problems: Problem[]; replaced: string[] } {
	const down = new Map(
		problems.flatMap((p) => (p.outage ? [[p.finding.fingerprint, p]] : [])),
	);
	const next: OutageHistory = {};
	for (const key of new Set([...Object.keys(history), ...down.keys()])) {
		const before = history[key];
		const problem = down.get(key);
		const downs = (before?.downs ?? []).filter(
			(at) => now.getTime() - Date.parse(at) < thresholds.unstableForMs,
		);
		if (problem && !before?.open) downs.push(now.toISOString());
		if (downs.length || problem)
			next[key] = {
				name: problem?.outage ?? before?.name ?? "",
				downs,
				open: problem !== undefined,
				proof: problem?.proof ?? before?.proof,
			};
	}
	const unstable = Object.entries(next).filter(
		([, { downs }]) => downs.length >= thresholds.unstableDowns,
	);
	const replaced = unstable.map(([key]) => key);
	return {
		history: next,
		replaced,
		problems: [
			...problems.filter(
				({ finding }) => !replaced.includes(finding.fingerprint),
			),
			...unstable.map(([key, { name, downs, open, proof }]): Problem => {
				const [routine, type, ...id] = key.split(":").slice(0, -1);
				return {
					urgent: null,
					over: `${name} has kept steady for a day.`,
					...(proof && { proof }),
					covers: down.get(key)?.covers ?? [],
					finding: {
						fingerprint: `${key}:unstable`,
						routine: routine as CuratorJob,
						severity: "warning",
						subject: {
							type: type as FindingSubject["type"],
							id: id.join(":"),
							name,
						},
						title: sentence(`${name} is unstable`),
						detail: `It stopped answering ${downs.length} times within a day${open ? ", and does not answer now" : ""}.`,
						source: `Network look at ${now.toISOString()}`,
						ask:
							sentence(name) +
							` keeps going down and coming back. What usually causes that, and how do I find out?`,
					},
				};
			}),
		],
	};
}

// What readings say over time. Each keeps a small state between passes.

/** One reading a day, oldest first: day as YYYY-MM-DD, percent used. */
export type StorageHistory = Record<string, [string, number][]>;

export interface Forecast {
	itemId: string;
	name: string;
	provider: string;
	checkedAt: string;
	used: number;
	grown: number;
	over: number;
	daysLeft: number;
}

const historyDays = 30;

/** Add today's reading of every volume, and forecast the ones that fill up within a month. */
export function trackStorage(
	history: StorageHistory,
	providers: readonly Provider[],
	today: string,
	/** Above this the storage routine reports it already. */
	reportedFrom: number,
): { history: StorageHistory; forecasts: Forecast[] } {
	const next: StorageHistory = {};
	const forecasts: Forecast[] = [];
	for (const { id, name: provider, reading } of providers)
		for (const item of reading?.items ?? []) {
			if (item.kind !== "drive" || item.progress === undefined) continue;
			if (item.labels?.type === "drive") continue;
			const key = `${id}/${item.id}`;
			const before = (history[key] ?? []).filter(([at]) => at !== today);
			const samples = [
				...before,
				[today, item.progress] as [string, number],
			].slice(-historyDays);
			next[key] = samples;
			const [first] = samples;
			const over = Math.round((Date.parse(today) - Date.parse(first[0])) / day);
			const grown = item.progress - first[1];
			if (over < thresholds.trendDays || grown <= 0) continue;
			const daysLeft = Math.floor(((100 - item.progress) * over) / grown);
			if (item.progress < reportedFrom && daysLeft <= thresholds.fullWithinDays)
				forecasts.push({
					itemId: item.id,
					name: item.name,
					provider,
					checkedAt: reading?.checkedAt ?? "",
					used: item.progress,
					grown,
					over,
					daysLeft,
				});
		}
	// A connection without a reading today keeps its history for when it is back.
	for (const [key, samples] of Object.entries(history))
		if (!next[key] && providers.some(({ id }) => key.startsWith(`${id}/`)))
			next[key] = samples;
	return { history: next, forecasts };
}

/** Tools that must keep running to make backups. */
const residentTool =
	/(?:^|[^a-z])(?:duplicati|kopia|backrest|urbackup)(?:[^a-z]|$)/i;
/** Tools that run, back up and end. */
const jobTool =
	/(?:^|[^a-z])(?:duplicacy|restic|borg(?:matic|base|warehouse)?)(?:[^a-z]|$)/i;
const notRunning = /\b(?:exited|stopped|dead)\b/i;

export interface StoppedBackup {
	itemId: string;
	name: string;
	provider: string;
	checkedAt: string;
	since: string;
	/** The exit code, when it ended with an error. */
	exit: number | null;
}

/**
 * Backup containers that are not as they should be, with the time each was first seen so. One that
 * runs, ends without an error and starts again tomorrow is fine.
 */
export function trackBackups(
	since: Record<string, string>,
	providers: readonly Provider[],
	now: Date,
): { since: Record<string, string>; stopped: StoppedBackup[] } {
	const next: Record<string, string> = {};
	const out: StoppedBackup[] = [];
	for (const { id, name: provider, reading } of providers)
		for (const item of reading?.items ?? []) {
			const state = `${item.status} ${item.detail ?? ""}`;
			if (item.kind !== "container" || !notRunning.test(state)) continue;
			const tool = `${item.name} ${item.labels?.image ?? ""}`;
			const code = Number(/\bexited \((\d+)\)/i.exec(state)?.[1] ?? 0);
			if (!residentTool.test(tool) && !(jobTool.test(tool) && code > 0))
				continue;
			const key = `${id}/${item.id}`;
			next[key] = since[key] ?? now.toISOString();
			if (now.getTime() - Date.parse(next[key]) >= thresholds.backupStoppedMs)
				out.push({
					itemId: item.id,
					name: item.name,
					provider,
					checkedAt: reading?.checkedAt ?? "",
					since: next[key],
					exit: code > 0 ? code : null,
				});
		}
	return { since: next, stopped: out };
}

export interface LateBackup {
	providerId: string;
	provider: string;
	name: string;
	/** When the service was asked. The age of a backup counts up to then, never up to now. */
	checkedAt: string;
	lastSuccessAt: string;
	/** The gap usually seen between two backups, once there are enough of them. */
	usualMs: number | null;
	/** An attempt a day or more after that success brought no new backup. */
	failed: boolean;
}

/** What is known of each backup, per connection and name. */
export type BackupHistory = Record<
	string,
	{
		last: string;
		/** Successes far enough apart to tell the usual gap, oldest first. */
		spaced: string[];
		/** Stays until a newer success is read: no answer is not a backup. */
		late?: Pick<
			LateBackup,
			"checkedAt" | "lastSuccessAt" | "usualMs" | "failed"
		>;
	}
>;

const keptBackups = 10;

/** One of the longer gaps seen, so a few extra backups change nothing. None before there are two. */
function usualGap(spaced: readonly string[]): number | null {
	const gaps = spaced
		.slice(1)
		.map((at, n) => Date.parse(at) - Date.parse(spaced[n]))
		.sort((a, b) => a - b);
	return gaps.length < 2 ? null : gaps[Math.floor(gaps.length * 0.75)];
}

/**
 * Backups that are late or whose last attempt failed, by the dates the services themselves report.
 * A date that is not known says nothing either way: no warning, and never that all is well.
 */
export function trackBackupDates(
	history: BackupHistory,
	providers: readonly Provider[],
): { history: BackupHistory; late: LateBackup[] } {
	const next: BackupHistory = {};
	const late: LateBackup[] = [];
	for (const { id, name: provider, reading } of providers) {
		const backups = reading?.ok ? reading.backups : undefined;
		for (const [key, known] of Object.entries(history)) {
			if (!key.startsWith(`${id}/`)) continue;
			// Gone from a list that is there: the service no longer has this backup.
			if (backups && !backups.some(({ name }) => key === `${id}/${name}`))
				continue;
			next[key] = known;
		}
		for (const { name, lastSuccessAt, lastAttemptAt } of backups ?? []) {
			if (!reading || !lastSuccessAt) continue;
			const key = `${id}/${name}`;
			const known = next[key];
			const newer =
				!known || Date.parse(lastSuccessAt) > Date.parse(known.last);
			// The newest file may have been deleted. That backup was made all the same.
			const last = newer ? lastSuccessAt : known.last;
			const spaced = [...(known?.spaced ?? [])];
			if (
				!spaced.length ||
				Date.parse(last) - Date.parse(spaced[spaced.length - 1]) >=
					thresholds.backupApartMs
			)
				spaced.push(last);
			const usualMs = usualGap(spaced);
			const success = Date.parse(last);
			const checked = Date.parse(reading.checkedAt);
			const attempt = lastAttemptAt ? Date.parse(lastAttemptAt) : success;
			const failed =
				attempt - success >= day &&
				// It may still be running.
				checked - attempt >= thresholds.backupApartMs;
			const isLate =
				failed ||
				checked - success > (usualMs ? 3 * usualMs : thresholds.backupLateMs);
			next[key] = {
				last,
				spaced: spaced.slice(-keptBackups),
				late: isLate
					? {
							checkedAt: reading.checkedAt,
							lastSuccessAt: last,
							usualMs,
							failed: failed || (!newer && !!known.late?.failed),
						}
					: newer
						? undefined
						: known.late,
			};
		}
		for (const [key, known] of Object.entries(next))
			if (known.late && key.startsWith(`${id}/`))
				late.push({
					providerId: id,
					provider,
					name: key.slice(id.length + 1),
					...known.late,
				});
	}
	return { history: next, late };
}

const watched = new Set(Object.keys(topicNames));

/** Conclusions worth telling that the pass before this one also reached. */
export function trackConclusions(
	since: Record<string, string>,
	conclusions: readonly Conclusion[],
	now: Date,
): { since: Record<string, string>; confirmed: Conclusion[] } {
	const current = conclusions.filter(
		({ topic, severity }) => severity !== "info" && watched.has(topic),
	);
	return {
		since: Object.fromEntries(
			current.map(({ id }) => [id, since[id] ?? now.toISOString()]),
		),
		confirmed: current.filter(
			({ id }) =>
				since[id] !== undefined &&
				now.getTime() - Date.parse(since[id]) >= thresholds.missedForMs,
		),
	};
}
