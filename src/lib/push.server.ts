import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import {
	generateVAPIDKeys,
	type PushSubscription,
	type RequestOptions,
	type SendResult,
	sendNotification,
} from "web-push";
import { z } from "zod";
import { db, dbPath } from "#/db";
import { pushSubscriptions } from "#/db/schema";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { authOrigin } from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { accountAccess } from "#/lib/organization.server";
import {
	DEFAULT_PUSH_EVENTS,
	PUSH_EVENTS,
	PUSH_NEWS,
	type PushDetail,
	type PushEvent,
} from "#/lib/push";

export type { PushEvent } from "#/lib/push";
export { PUSH_EVENTS } from "#/lib/push";

export type PushTransport = (
	subscription: PushSubscription,
	payload: string,
	options: RequestOptions,
) => Promise<Pick<SendResult, "statusCode">>;

const headers = { "Cache-Control": "no-store" };
const eventSchema = z.enum(PUSH_EVENTS);
const eventsSchema = z
	.array(eventSchema)
	.max(PUSH_EVENTS.length)
	.refine((events) => new Set(events).size === events.length);
const endpointSchema = z.string().min(1).max(4096);
const subscriptionSchema = z
	.object({
		endpoint: endpointSchema,
		expirationTime: z.number().nullish(),
		keys: z.object({
			p256dh: z.string().min(1).max(128),
			auth: z.string().min(1).max(64),
		}),
	})
	.strict();
const subscribeSchema = z
	.object({
		action: z.literal("subscribe").default("subscribe"),
		subscription: subscriptionSchema,
		events: eventsSchema.optional(),
	})
	.strict();
const endpointBodySchema = z.object({ endpoint: endpointSchema }).strict();
const testSchema = endpointBodySchema.extend({
	action: z.literal("test"),
});
const preferencesSchema = endpointBodySchema.extend({
	action: z.literal("preferences"),
	events: eventsSchema,
});

const payloads: Record<PushEvent, { body: string; tag: string }> = {
	"service-status": {
		body: "A service status changed.",
		tag: "ancharr-service-status",
	},
	"media-activity": {
		body: "Media activity needs your attention.",
		tag: "ancharr-media-activity",
	},
	"action-status": {
		body: "An action needs your attention.",
		tag: "ancharr-action-status",
	},
	"new-device": {
		body: "A new device answered on your network.",
		tag: "ancharr-new-device",
	},
};

function responseError(status: number, error: string): Response {
	return Response.json({ ok: false, error }, { status, headers });
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
	const result = schema.safeParse(input);
	if (!result.success) throw responseError(400, "Invalid push request");
	return result.data;
}

function validKey(value: string, bytes: number): boolean {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
	const decoded = Buffer.from(value, "base64url");
	return decoded.length === bytes && decoded.toString("base64url") === value;
}

function validateEndpoint(value: string): string {
	let endpoint: URL;
	try {
		endpoint = new URL(value);
	} catch {
		throw responseError(400, "Invalid push endpoint");
	}
	const knownHost =
		[
			"fcm.googleapis.com",
			"updates.push.services.mozilla.com",
			"web.push.apple.com",
		].includes(endpoint.hostname) ||
		endpoint.hostname === "notify.windows.com" ||
		endpoint.hostname.endsWith(".notify.windows.com");
	if (
		endpoint.protocol !== "https:" ||
		!knownHost ||
		(endpoint.port !== "" && endpoint.port !== "443") ||
		endpoint.username !== "" ||
		endpoint.password !== "" ||
		endpoint.hash !== ""
	) {
		throw responseError(400, "Unsupported push endpoint");
	}
	return endpoint.toString();
}

function validateSubscription(
	subscription: PushSubscription,
): PushSubscription {
	const key = subscription.keys.p256dh;
	if (
		!validKey(key, 65) ||
		Buffer.from(key, "base64url")[0] !== 4 ||
		!validKey(subscription.keys.auth, 16)
	) {
		throw responseError(400, "Invalid push encryption keys");
	}
	return {
		endpoint: validateEndpoint(subscription.endpoint),
		keys: { p256dh: key, auth: subscription.keys.auth },
	};
}

type VapidConfig = { subject: string; publicKey: string; privateKey: string };

function readVapidFile(file: string): VapidConfig {
	const value = JSON.parse(
		fs.readFileSync(file, "utf8"),
	) as Partial<VapidConfig>;
	if (
		typeof value.publicKey !== "string" ||
		typeof value.privateKey !== "string" ||
		!validKey(value.publicKey, 65) ||
		!validKey(value.privateKey, 32)
	) {
		throw new Error("Invalid local Web Push VAPID configuration");
	}
	fs.chmodSync(file, 0o600);
	return {
		subject: vapidSubject(),
		publicKey: value.publicKey,
		privateKey: value.privateKey,
	};
}

function vapidSubject(): string {
	return (
		process.env.VAPID_SUBJECT?.trim() ||
		(authOrigin.startsWith("https:") ? authOrigin : "mailto:owner@localhost")
	);
}

function vapidConfig(): VapidConfig {
	const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
	const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
	if (publicKey && privateKey) {
		if (!validKey(publicKey, 65) || !validKey(privateKey, 32)) {
			throw new Error("Invalid Web Push VAPID configuration");
		}
		return { subject: vapidSubject(), publicKey, privateKey };
	}
	if (publicKey || privateKey) {
		throw new Error("Both Web Push VAPID keys must be configured together");
	}

	const file = path.join(path.dirname(dbPath), ".web-push-vapid.json");
	if (fs.existsSync(file)) return readVapidFile(file);
	// Write privately, then link into place, so a concurrent reader or a crash never sees a partial file.
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	try {
		fs.writeFileSync(temp, JSON.stringify(generateVAPIDKeys()), {
			flag: "wx",
			mode: 0o600,
		});
		fs.linkSync(temp, file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	} finally {
		fs.rmSync(temp, { force: true });
	}
	return readVapidFile(file);
}

function eventsOf(value: string): PushEvent[] {
	return z.array(eventSchema).parse(JSON.parse(value));
}

function publicSubscription(row: { endpoint: string; eventsJson: string }): {
	endpoint: string;
	events: PushEvent[];
} {
	return { endpoint: row.endpoint, events: eventsOf(row.eventsJson) };
}

function removeSubscription(userId: string, endpoint: string): void {
	db.delete(pushSubscriptions)
		.where(
			and(
				eq(pushSubscriptions.userId, userId),
				eq(pushSubscriptions.endpoint, endpoint),
			),
		)
		.run();
}

/**
 * Messages with one topic replace each other while they wait. The push service can read it, so it
 * is a keyed hash that also differs between browsers. 32 characters is the most RFC 8030 allows.
 */
function topicOf(signingKey: string, endpoint: string, about: string): string {
	// Its own key, so the signing key is used for nothing but signing.
	const key = createHmac("sha256", signingKey)
		.update("ancharr push topic v1")
		.digest();
	return createHmac("sha256", key)
		.update(`${endpoint}\n${about}`)
		.digest("base64url")
		.slice(0, 32);
}

const daySeconds = 24 * 60 * 60;

async function deliver(
	row: typeof pushSubscriptions.$inferSelect,
	payload: { body: string; tag: string },
	transport: PushTransport,
	detail?: PushDetail,
): Promise<"sent" | "gone" | "failed"> {
	const config = vapidConfig();
	const topic = topicOf(
		config.privateKey,
		row.endpoint,
		detail?.problem ?? payload.tag,
	);
	try {
		const result = await transport(
			{
				endpoint: row.endpoint,
				keys: { p256dh: row.p256dh, auth: row.auth },
			},
			JSON.stringify({
				title: "Ancharr",
				body: detail ? PUSH_NEWS[detail.news] : payload.body,
				// On the device too, only news about the same problem may replace it.
				tag: detail ? topic : payload.tag,
				...(detail && { at: detail.at.toISOString() }),
				data: { url: "/" },
			}),
			{
				vapidDetails: config,
				// News about a problem waits for a phone without a connection, its end too, because that
				// replaces an alarm that still waits. The rest is soon out of date.
				TTL: detail ? daySeconds : payload.tag === "ancharr-test" ? 60 : 300,
				timeout: 10_000,
				urgency:
					detail && detail.news !== "connection-back" ? "high" : "normal",
				topic,
			},
		);
		if (result.statusCode === 404 || result.statusCode === 410) {
			removeSubscription(row.userId, row.endpoint);
			return "gone";
		}
		return result.statusCode >= 200 && result.statusCode < 300
			? "sent"
			: "failed";
	} catch (error) {
		const status =
			typeof error === "object" &&
			error !== null &&
			"statusCode" in error &&
			typeof error.statusCode === "number"
				? error.statusCode
				: undefined;
		if (status === 404 || status === 410) {
			removeSubscription(row.userId, row.endpoint);
			return "gone";
		}
		return "failed";
	}
}

type PushResult = { sent: number; removed: number; failed: number };

const adminEvents = new Set<PushEvent>(["action-status", "new-device"]);

function activeEligibleAccount(userId: string, event: PushEvent): boolean {
	const access = accountAccess(userId);
	return Boolean(access && (!adminEvents.has(event) || access.canManage));
}

/** Send a fixed, non-private event notification to one account's opted-in browsers. */
export async function sendPushEvent(
	userId: string,
	event: PushEvent,
	transport: PushTransport = sendNotification,
	detail?: PushDetail,
): Promise<PushResult> {
	const rows = db
		.select()
		.from(pushSubscriptions)
		.where(eq(pushSubscriptions.userId, userId))
		.all()
		.filter((row) => eventsOf(row.eventsJson).includes(event));
	if (!rows.length || !activeEligibleAccount(userId, event)) {
		return { sent: 0, removed: 0, failed: 0 };
	}
	const results = await Promise.all(
		rows.map((row) => deliver(row, payloads[event], transport, detail)),
	);
	return {
		sent: results.filter((result) => result === "sent").length,
		removed: results.filter((result) => result === "gone").length,
		failed: results.filter((result) => result === "failed").length,
	};
}

/** Notify only active accounts that opted in; action status is restricted to admins. */
export async function broadcastPushEvent(
	event: PushEvent,
	transport: PushTransport = sendNotification,
	detail?: PushDetail,
): Promise<PushResult> {
	const recipients = db
		.selectDistinct({ userId: pushSubscriptions.userId })
		.from(pushSubscriptions)
		.all();
	const results = await Promise.all(
		recipients.map(({ userId }) =>
			sendPushEvent(userId, event, transport, detail),
		),
	);
	return results.reduce<PushResult>(
		(total, result) => ({
			sent: total.sent + result.sent,
			removed: total.removed + result.removed,
			failed: total.failed + result.failed,
		}),
		{ sent: 0, removed: 0, failed: 0 },
	);
}

export interface BrowserChoice {
	/** Stands for the browser's endpoint, which stays on the server. */
	id: string;
	events: PushEvent[];
}

const browserId = (endpoint: string) =>
	createHash("sha256").update(endpoint).digest("hex").slice(0, 16);

/** Which events each of this account's opted-in browsers gets. */
export function notificationChoices(userId: string): BrowserChoice[] {
	return db
		.select({
			endpoint: pushSubscriptions.endpoint,
			eventsJson: pushSubscriptions.eventsJson,
		})
		.from(pushSubscriptions)
		.where(eq(pushSubscriptions.userId, userId))
		.orderBy(pushSubscriptions.endpoint)
		.all()
		.map((row) => ({
			id: browserId(row.endpoint),
			events: eventsOf(row.eventsJson),
		}));
}

/** Set the events of these browsers of this account. Any other browser keeps its own. */
export function setNotificationChoices(
	userId: string,
	choices: readonly BrowserChoice[],
): void {
	const wanted = new Map(choices.map(({ id, events }) => [id, events]));
	const rows = db
		.select({ endpoint: pushSubscriptions.endpoint })
		.from(pushSubscriptions)
		.where(eq(pushSubscriptions.userId, userId))
		.all();
	for (const { endpoint } of rows) {
		const events = wanted.get(browserId(endpoint));
		if (events)
			db.update(pushSubscriptions)
				.set({ eventsJson: JSON.stringify(events), updatedAt: new Date() })
				.where(eq(pushSubscriptions.endpoint, endpoint))
				.run();
	}
}

export async function handlePushRequest(
	request: Request,
	transport: PushTransport = sendNotification,
): Promise<Response> {
	const session = await authorize(request, "member");
	if (session instanceof Response) return session;
	return runAsSignedInUser(session, () =>
		respond(request, session.user.id, transport),
	);
}

async function respond(
	request: Request,
	userId: string,
	transport: PushTransport,
): Promise<Response> {
	try {
		if (request.method === "GET") {
			// Create the VAPID key only when a browser is opting in (?key), not on every settings view.
			const withKey = new URL(request.url).searchParams.has("key");
			const subscriptions = db
				.select({
					endpoint: pushSubscriptions.endpoint,
					eventsJson: pushSubscriptions.eventsJson,
				})
				.from(pushSubscriptions)
				.where(eq(pushSubscriptions.userId, userId))
				.all()
				.map(publicSubscription);
			return Response.json(
				withKey
					? { publicKey: vapidConfig().publicKey, subscriptions }
					: { subscriptions },
				{ headers },
			);
		}

		if (request.method === "DELETE") {
			const body = parse(endpointBodySchema, await readJson(request, 4096));
			removeSubscription(userId, validateEndpoint(body.endpoint));
			return Response.json({ ok: true }, { headers });
		}

		if (request.method !== "POST") {
			return responseError(405, "Method not allowed");
		}
		const input = await readJson(request, 8192);
		const action =
			typeof input === "object" && input !== null && "action" in input
				? input.action
				: "subscribe";

		if (action === "test") {
			const body = parse(testSchema, input);
			const endpoint = validateEndpoint(body.endpoint);
			const row = db
				.select()
				.from(pushSubscriptions)
				.where(
					and(
						eq(pushSubscriptions.userId, userId),
						eq(pushSubscriptions.endpoint, endpoint),
					),
				)
				.get();
			if (!row) throw responseError(404, "Push subscription not found");
			const result = await deliver(
				row,
				{ body: "Test notification", tag: "ancharr-test" },
				transport,
			);
			if (result === "gone") {
				throw responseError(
					410,
					"This push subscription expired. Enable notifications again.",
				);
			}
			if (result === "failed") {
				throw responseError(502, "The push service could not deliver the test");
			}
			return Response.json({ ok: true }, { headers });
		}

		if (action === "preferences") {
			const body = parse(preferencesSchema, input);
			const endpoint = validateEndpoint(body.endpoint);
			const updated = db
				.update(pushSubscriptions)
				.set({
					eventsJson: JSON.stringify(body.events),
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(pushSubscriptions.userId, userId),
						eq(pushSubscriptions.endpoint, endpoint),
					),
				)
				.run();
			if (!updated.changes) {
				throw responseError(404, "Push subscription not found");
			}
			return Response.json({ ok: true, events: body.events }, { headers });
		}

		if (action !== "subscribe") {
			throw responseError(400, "Invalid push action");
		}
		const body = parse(subscribeSchema, input);
		const subscription = validateSubscription(body.subscription);
		const events = body.events ?? [...DEFAULT_PUSH_EVENTS];
		const saved = db.transaction(() => {
			const existing = db
				.select({ userId: pushSubscriptions.userId })
				.from(pushSubscriptions)
				.where(eq(pushSubscriptions.endpoint, subscription.endpoint))
				.get();
			if (existing && existing.userId !== userId) return null;
			db.insert(pushSubscriptions)
				.values({
					endpoint: subscription.endpoint,
					userId,
					p256dh: subscription.keys.p256dh,
					auth: subscription.keys.auth,
					eventsJson: JSON.stringify(events),
					createdAt: new Date(),
					updatedAt: new Date(),
				})
				.onConflictDoUpdate({
					target: pushSubscriptions.endpoint,
					set: {
						p256dh: subscription.keys.p256dh,
						auth: subscription.keys.auth,
						eventsJson: JSON.stringify(events),
						updatedAt: new Date(),
					},
				})
				.run();
			return { created: !existing };
		});
		if (!saved) {
			throw responseError(409, "Push subscription belongs to another account");
		}
		return Response.json(
			{ ok: true, endpoint: subscription.endpoint, events },
			{ status: saved.created ? 201 : 200, headers },
		);
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof z.ZodError) {
			return responseError(400, "Invalid push request");
		}
		return responseError(503, "Web Push is not configured");
	}
}
