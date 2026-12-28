/**
 * Curator contract (T176). Browser-safe: types and constants only. The curator keeps the
 * knowledge base true after setup. Code does all the checking; a model only explains.
 */

/** The curator's entries in the routine engine. */
export const curatorJobs = [
	"device-check",
	"network-scan",
	"knowledge-upkeep",
] as const;
export type CuratorJob = (typeof curatorJobs)[number];
export const isCuratorJob = (id: string): id is CuratorJob =>
	(curatorJobs as readonly string[]).includes(id);

/**
 * Small jobs between the routines, with no settings of their own. heartbeat asks devices that are
 * always on for a sign of life. search looks for a silent device at other addresses. watch-new
 * looks for new devices, for owners who want to be told at once.
 */
export type QuietJob = "heartbeat" | "search" | "watch-new";
export type PassJob = CuratorJob | QuietJob;
/** The routine whose switch turns a job off. */
export const routineOf = (job: PassJob): CuratorJob =>
	job === "heartbeat" || job === "search"
		? "device-check"
		: job === "watch-new"
			? "network-scan"
			: job;

/** The watch over recorded devices. It goes on beside a setup that is at work, and writes no knowledge. */
export const isWatch = (job: PassJob): boolean =>
	job === "heartbeat" || job === "device-check";

/** What of the watch is overdue: all of it, the device check, or the heartbeat. */
export type Stalled = "all" | "check" | "heartbeat";

const minute = 60_000;
const day = 1440 * minute;

/** When a difference counts. One missed answer is never "gone", and no answer is not "removed". */
export const thresholds = {
	/** Looks that must agree before something new or different is believed, and over how long. */
	seenLooks: 2,
	seenForMs: 30 * minute,
	/** Misses in a row, in finished looks only, before something is "not answering". */
	missedLooks: 3,
	missedForMs: 10 * minute,
	/** How often devices that are always on are asked for a sign of life. */
	beatMs: 10 * minute,
	/** A silent device may only have a new address. The search for it delays the alarm by no more. */
	searchDelayMs: 10 * minute,
	/** One search per device in this time, and so many a day in all. */
	searchAgainMs: 6 * 60 * minute,
	searchesPerDay: 4,
	/** How often to look for new devices when the owner wants to be told at once. */
	watchNewMs: 60 * minute,
	/** By then the nightly scan has run, unless it is turned off. */
	nextScanMs: 26 * 60 * minute,
	/**
	 * The same key at another address proves that the device is on. Counted from the first miss: with
	 * one heartbeat before that and one after, the owner hears of it within 30 minutes.
	 */
	movingMs: 15 * minute,
	/** Unfinished checks in a row after which the owner hears that outages may be missed. */
	unfinishedLooks: 3,
	/**
	 * Without a finished heartbeat for this long, whatever the reason, the owner hears the same. A
	 * device check has twice its own interval, but no less than this.
	 */
	stalledMs: 60 * minute,
	/**
	 * One pass looks at the network for this long at most, at every pace, and goes on in the next.
	 * With what follows the look, the heartbeat gets its turn after five minutes.
	 */
	lookMs: 3.5 * minute,
	/** A pass that starts just before a heartbeat is due still gets this long. */
	leastMs: 0.5 * minute,
	/** A pass that has not given way this long after the heartbeat was due hangs. It is ended. */
	graceMs: 2 * minute,
	/** The heartbeat asks every silent device in one go, which takes its time at the slow pace. */
	longestBeatMs: 45 * minute,
	/** New devices recorded in one pass and in a day. The rest is one line. */
	newPerPass: 10,
	newPerDay: 30,
	/** Silence after which the owner is asked, once, whether to mark a device offline. */
	absentLooks: 20,
	absentForMs: 14 * day,
	/** Share of looks a device must answer to count as usually on, once there are enough looks. */
	usuallyOn: 0.9,
	usuallyOnLooks: 24,
	/** This many outages within a day are one problem: the device is unstable. */
	unstableDowns: 3,
	unstableForMs: day,
	/**
	 * More than this share of the devices that are usually on, and the router with them, silent at
	 * once means Ancharr itself is cut off. Without a router to ask, all of at least this many.
	 */
	blindShare: 0.5,
	blindDevices: 3,
	/** A second look at something unusual comes this soon, a few times an hour at most. */
	recheckMs: 5 * minute,
	looksPerHour: 5,
	/** An identification this sure may be recorded as a service. */
	confidence: 0.6,
	/** Storage: days of growth needed for a forecast, and how near "full" must be to say so. */
	trendDays: 7,
	fullWithinDays: 30,
	/** A stopped backup tool is reported after this long. */
	backupStoppedMs: day,
	/** A backup is late after three times its usual gap, or after this long while that is unknown. */
	backupLateMs: 8 * day,
	/**
	 * Backups closer together than this do not tell the usual gap, and an attempt younger than this
	 * may still be running.
	 */
	backupApartMs: 0.5 * day,
	/** A scan this late was missed. It then waits for a quiet moment. */
	missedScanMs: 60 * minute,
	/** A question can be answered with yes only while the last finished check is this recent. */
	reasonForMs: day,
	/** A removed device known only by its address is forgotten after this long without an answer. */
	removedSilentMs: 7 * day,
	/** And after this long at the latest, whatever answers there. */
	removedForMs: 30 * day,
	/** An open question expires after this long, and is asked once more. */
	questionMs: 7 * day,
	/** The same problem is not pushed again within this time. */
	noticeMs: day,
} as const;

/**
 * Tokens the model may use a day. One explanation reserves about 2,000, so this allows roughly
 * ten: enough for a busy day, and too little to surprise anyone on a paid plan.
 */
export const defaultDailyTokens = 20_000;
export const maxDailyTokens = 1_000_000;

/** Whether a device should always answer. auto: Ancharr decides from what it saw. */
export const watchModes = ["auto", "yes", "no"] as const;
export type WatchMode = (typeof watchModes)[number];

export interface WatchedDevice {
	hostId: string;
	name: string;
	mode: WatchMode;
	/** Whether its silence is reported now, after the owner's choice or the automatic rule. */
	watched: boolean;
}

/** A device the owner removed, and how it is known again. */
export interface RemovedDevice {
	hostId: string;
	name: string;
	/** Its last address. */
	ip: string;
	/** Certificate keys that identify it, at any address. */
	keys: string[];
	/** What proved to run there. With neither, only the address speaks for it. */
	services: string[];
	/** Every port it was ever seen with. Another one belongs to another device. */
	ports: number[];
	removedAt: string;
}

/** The same for the settings page. */
export interface RemovedView {
	hostId: string;
	name: string;
	ip: string;
	/** Nothing but its address is known. */
	byAddress: boolean;
}

/** A name with its address, unless the name says it already. */
export const placed = (name: string, address: string): string =>
	name.includes(address) ? name : `${name} at ${address}`;

/** "the device at ..." often stands first. A name somebody chose keeps its own spelling. */
export const sentence = (text: string): string => text.replace(/^the /, "The ");

/** Text a device reported. Always shown as a quotation, never followed. */
export interface Reported {
	untrusted: true;
	text: string;
}

export interface CuratorItem {
	at: string;
	/** Fixed text with addresses and recorded names. */
	text: string;
	/** What devices called themselves, kept apart from the text. */
	reported: Reported[];
}

export interface CuratorQuestion {
	key: string;
	title: string;
	why: string;
	/** What would change, one line per field: before, then after. */
	lines: string[];
	choices: { id: "apply" | "keep"; label: string }[];
	/** Covers exactly the change shown. An answer that carries another one is refused. */
	hash: string;
	askedAt: string;
}

export interface CuratorUndo {
	runId: string;
	at: string;
	changes: number;
}

/** The change summary in the briefing, short enough to read in half a minute. */
export interface CuratorSummary {
	/** waiting: `note` says why Ancharr does not know how the network is right now. */
	status: "ok" | "waiting";
	note: string | null;
	headline: string;
	since: string | null;
	lastLookAt: string | null;
	changed: CuratorItem[];
	did: CuratorItem[];
	/** Items of either list that are not shown. */
	more: number;
	needsYou: CuratorQuestion[];
	moreQuestions: number;
	/** Written by the model from the items above. Nobody confirmed it. */
	explanation: { text: string; at: string } | null;
	undo: CuratorUndo[];
	tokens: { limit: number; used: number };
}
