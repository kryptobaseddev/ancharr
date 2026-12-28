export const PUSH_EVENTS = [
	"service-status",
	"media-activity",
	"action-status",
	"new-device",
] as const;
export type PushEvent = (typeof PUSH_EVENTS)[number];

export const ADMIN_PUSH_EVENTS = [
	"action-status",
	"new-device",
] as const satisfies readonly PushEvent[];

const adminPushEvents = new Set<PushEvent>(ADMIN_PUSH_EVENTS);

export function isAdminPushEvent(event: PushEvent): boolean {
	return adminPushEvents.has(event);
}

export function pushEventsForRole(isAdmin: boolean): readonly PushEvent[] {
	return isAdmin
		? PUSH_EVENTS
		: PUSH_EVENTS.filter((event) => !isAdminPushEvent(event));
}

export function filterPushEventsForRole(
	events: readonly PushEvent[],
	isAdmin: boolean,
): PushEvent[] {
	return isAdmin
		? [...events]
		: events.filter((event) => !isAdminPushEvent(event));
}

/** On unless someone turns them off. A new device waits for the summary unless asked for. */
export const DEFAULT_PUSH_EVENTS: readonly PushEvent[] = PUSH_EVENTS.filter(
	(event) => event !== "new-device",
);

export const PUSH_EVENT_LABELS: Record<PushEvent, string> = {
	"service-status": "Service status changes",
	"media-activity": "Media requests and downloads",
	"action-status": "Action approvals and completion",
	"new-device":
		"New devices, at once (Ancharr then checks for new devices every hour)",
};

/**
 * What a status push may say beyond its event, the weightiest first. Fixed texts: a push shows on
 * a locked screen, so it never carries a name or an address.
 */
export const PUSH_NEWS = {
	"cut-off": "Ancharr cannot reach your network. Open Ancharr for details.",
	device: "A device you rely on stopped answering. Open Ancharr for details.",
	service: "A service you rely on stopped answering. Open Ancharr for details.",
	storage: "Storage is almost full. Open Ancharr for details.",
	"certificate-expired": "A certificate has expired. Open Ancharr for details.",
	certificate: "A certificate has a problem. Open Ancharr for details.",
	route:
		"A name or route on your network has a problem. Open Ancharr for details.",
	moved: "A device you rely on has a new address. Open Ancharr for details.",
	unfinished: "Ancharr could not finish its checks, so it may miss an outage.",
	"connection-failed":
		"A connection stopped working, so what is behind it may be down. Open Ancharr for details.",
	"connection-back": "A connection works again.",
} as const;
export type PushNews = keyof typeof PUSH_NEWS;

/** A status push about one problem. */
export interface PushDetail {
	news: PushNews;
	/** Names the problem, so newer news about it replaces older. It never leaves the hub as it is. */
	problem: string;
	at: Date;
}

export type PushSubscriptionRecord = {
	endpoint: string;
	events: PushEvent[];
};

export type PushConfiguration = {
	/** Present only when requested with ?key during opt-in. */
	publicKey?: string;
	subscriptions: PushSubscriptionRecord[];
};
