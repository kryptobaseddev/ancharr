import { listPublicProviders } from "#/lib/adapters/registry.server";
import { primaryCounts } from "#/lib/kb/akb/runtime.server";
import { exportKnowledgeBase } from "#/lib/kb/engine.server";
import { checksDown, checksRun } from "#/lib/routines/alive";
import { keepLabel } from "./change.server";
import { isWatched } from "./drift";
import { approval } from "./look.server";
import { plainNames } from "./naming.server";
import {
	type CuratorEvent,
	checkSettings,
	dailyTokens,
	eventsSince,
	lastExplanation,
	lastLookAt,
	openQuestions,
	readRemoved,
	readSightings,
	readState,
	readWatch,
	setupWrites,
	tokensUsed,
	undoableRuns,
} from "./store.server";
import {
	type CuratorItem,
	type CuratorSummary,
	type RemovedView,
	type Stalled,
	sentence,
	thresholds,
	type WatchedDevice,
} from "./types";
import { connectedHosts } from "./workflows";

const day = 24 * 60 * 60_000;
const shown = 5;
const questions = 3;

const item = ({ at, text, reported }: CuratorEvent): CuratorItem => ({
	at: at.toISOString(),
	text,
	reported,
});

/** Why Ancharr does not know how things are, or null. When it does not know, it says so. */
function blindSpot(now: Date): string | null {
	const { enabled, intervalMinutes } = checkSettings();
	if (!enabled)
		return "The device check is turned off, so Ancharr does not notice when something stops answering.";
	const last = lastLookAt();
	const unfinished = readState<{
		looks: number;
		since: string;
		stalled?: Stalled;
	} | null>("unfinished", null);
	const from = (at: string) => `since ${at.slice(0, 16).replace("T", " ")} UTC`;
	const since = last ? from(last.toISOString()) : "yet";
	if (unfinished?.stalled === "heartbeat")
		return `Ancharr could not ask your devices for a sign of life ${from(unfinished.since)}, so it may notice an outage late.`;
	if (unfinished && unfinished.looks >= thresholds.unfinishedLooks)
		return `Ancharr could not finish a check ${since}, so it may miss an outage.`;
	const late = Math.max(3 * intervalMinutes, 180) * 60_000;
	return last && now.getTime() - last.getTime() > late
		? `Ancharr has not finished a check ${since}, so what happened after that is unknown.`
		: null;
}

/** Asked of the records themselves. While they cannot be read, nobody knows. */
function nothingRecorded(): boolean {
	try {
		const { hostsCount, servicesCount } = primaryCounts();
		return hostsCount + servicesCount === 0;
	} catch {
		return false;
	}
}

function noteOf(now: Date): Pick<CuratorSummary, "status" | "note"> {
	if (!checksRun()) return { status: "waiting", note: checksDown };
	if (!approval())
		return {
			status: "waiting",
			note: "No network range is approved, so Ancharr does not look at your network. Approve one in setup.",
		};
	const empty = nothingRecorded();
	const unknown = empty ? null : blindSpot(now);
	if (unknown) return { status: "waiting", note: unknown };
	if (setupWrites())
		return {
			status: "ok",
			note: "Setup is at work. Ancharr watches your recorded devices, and everything else waits until it is done.",
		};
	if (empty)
		return {
			status: "ok",
			note: "Nothing recorded yet, so there is nothing to check.",
		};
	return {
		status: "ok",
		note: readState("scan-gaps", false)
			? "The last scan ran out of time before it reached every address, so a new device may be missing."
			: readState("scan-blocked", null)
				? "The last scan stopped early, because the gateway seemed to block it. It tries again tomorrow. A slower pace in setup may help."
				: null,
	};
}

/** Every recorded device, and whether its silence would be reported. */
export async function watchedDevices(): Promise<WatchedDevice[]> {
	const archive = await exportKnowledgeBase();
	const sightings = readSightings();
	const input = {
		archive,
		watch: readWatch(),
		connected: connectedHosts(archive, listPublicProviders()),
	};
	const plain = plainNames();
	return (archive.inventory.hosts ?? []).map((host) => ({
		hostId: host.id,
		name: sentence(plain.get(`host:${host.id}`) ?? host.name),
		mode: input.watch.get(host.id) ?? "auto",
		watched: isWatched(host, sightings.get(host.ip), input),
	}));
}

/** Devices the owner removed, unless they are recorded again. */
export async function removedDevices(): Promise<RemovedView[]> {
	const { inventory } = await exportKnowledgeBase();
	const recorded = new Set(inventory.hosts?.map(({ id }) => id));
	return readRemoved()
		.filter(({ hostId }) => !recorded.has(hostId))
		.map(({ hostId, name, ip, keys, services }) => ({
			hostId,
			name,
			ip,
			byAddress: !keys.length && !services.length,
		}));
}

/** What changed, what was done and what needs the owner, since they last said "Got it". */
export function curatorSummary(now = new Date()): CuratorSummary {
	const seen = readState<string | null>("seen", null);
	const from = new Date(
		seen
			? Math.max(Date.parse(seen), now.getTime() - 30 * day)
			: now.getTime() - 7 * day,
	);
	const events = eventsSince(from);
	const changed = events.filter(({ level }) => level === "changed");
	const did = events.filter(({ level }) => level === "did");
	const open = openQuestions();
	const look = lastLookAt();
	const explanation = lastExplanation();
	const parts = [
		changed.length && `${changed.length} changed`,
		did.length && `${did.length} recorded for you`,
		open.length && `${open.length} need${open.length === 1 ? "s" : ""} you`,
	].filter(Boolean);
	return {
		...noteOf(now),
		headline: parts.length
			? parts.join(" · ")
			: look
				? "Nothing changed on your network"
				: "Ancharr has not looked at your network yet",
		since: seen,
		lastLookAt: look?.toISOString() ?? null,
		changed: changed.slice(0, shown).map(item),
		did: did.slice(0, shown).map(item),
		more: Math.max(0, changed.length - shown) + Math.max(0, did.length - shown),
		needsYou: open.slice(0, questions).map((q) => ({
			key: q.key,
			title: q.title,
			why: q.why,
			lines: q.lines,
			hash: q.hash,
			askedAt: q.askedAt.toISOString(),
			choices: [
				{ id: "apply", label: "Yes, change it" },
				{ id: "keep", label: keepLabel },
			],
		})),
		moreQuestions: Math.max(0, open.length - questions),
		explanation:
			explanation && Date.parse(explanation.at) > from.getTime()
				? explanation
				: null,
		undo: undoableRuns(new Date(now.getTime() - 7 * day))
			.slice(0, questions)
			.map(({ runId, at, changes }) => ({
				runId,
				at: at.toISOString(),
				changes,
			})),
		tokens: { limit: dailyTokens(), used: tokensUsed(now) },
	};
}
