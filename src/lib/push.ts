export const PUSH_EVENTS = [
	"service-status",
	"media-activity",
	"action-status",
] as const;
export type PushEvent = (typeof PUSH_EVENTS)[number];

export const PUSH_EVENT_LABELS: Record<PushEvent, string> = {
	"service-status": "Service status changes",
	"media-activity": "Media requests and downloads",
	"action-status": "Action approvals and completion",
};

export type PushSubscriptionRecord = {
	endpoint: string;
	events: PushEvent[];
};

export type PushConfiguration = {
	/** Present only when requested with ?key during opt-in. */
	publicKey?: string;
	subscriptions: PushSubscriptionRecord[];
};
