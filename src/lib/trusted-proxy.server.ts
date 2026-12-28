import { z } from "zod";
import { controlSqlite as sqlite } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { authOrigin } from "#/lib/better-auth.server";
import {
	containerAt,
	onOwnNetwork,
	placeOf,
} from "#/lib/docker-network.server";
import { readJson } from "#/lib/json.server";
import { forwardProbe } from "#/lib/owner-request";
import { plainAddress, proxiesFromSettings } from "#/lib/rate-limit.server";

/**
 * The administrator's yes or no to "is this your proxy?". The answer lives in SQLite and is read
 * there for each request, so every loaded copy of this module follows it at once.
 */
export type ProxyState =
	/** Nothing to ask: no proxy in between, or ANCHARR_TRUSTED_PROXIES decides. */
	| { state: "none" }
	/** This request came through one container on Ancharr's main Docker network. */
	| { state: "ask"; address: string; container: string; declined: boolean }
	/** Something forwards, but it cannot be shown to be one proxy, so it is never offered. */
	| {
			state: "advice";
			address: string;
			declined: boolean;
			/** It is on a Docker network of Ancharr's that is not its main one. */
			otherNetwork: boolean;
	  }
	| { state: "trusted"; address: string; container: string };

type Answer = { address: string; container: string; trusted: number };

const headers = { "Cache-Control": "no-store" };
const answerSchema = z.strictObject({
	answer: z.enum(["yes", "no"]),
	// What the question named, so nobody confirms something they did not read.
	address: z.string().max(64),
	container: z.string().max(300).optional(),
});

function answerWhere(where: string, ...values: string[]): Answer | undefined {
	return sqlite
		.prepare<string[], Answer>(
			`SELECT address, container, trusted FROM proxy_answers WHERE ${where}`,
		)
		.get(...values);
}

function endTrust({ address, container }: Answer): void {
	sqlite
		.transaction(() => {
			const { changes } = sqlite
				.prepare(
					"DELETE FROM proxy_answers WHERE address = ? AND container = ? AND trusted = 1",
				)
				.run(address, container);
			if (changes) auditAction("ui", "auth.proxy.ended", "ok", address);
		})
		.immediate();
}

/**
 * Whether the administrator trusts this address and it is still the same container. Asked for
 * every forwarded request, because Docker may give the address to another container at any time.
 */
export async function isTrustedProxy(address: string): Promise<boolean> {
	const answer = answerWhere("address = ? AND trusted = 1", address);
	if (!answer) return false;
	const container = await containerAt(address);
	if (container === answer.container) return true;
	// No name proves nothing either way: this request is not trusted, the answer stays.
	if (container) endTrust(answer);
	return false;
}

async function look(
	request: Request,
	peer: string | undefined,
): Promise<ProxyState> {
	if (proxiesFromSettings) return { state: "none" };
	const address = plainAddress(peer);
	const host = request.headers.get("host") ?? new URL(request.url).host;
	// The proxy must have written the last hop. When that is still what Ancharr's page sent, there is
	// no proxy, or one that would hand on a forged address just the same.
	const hop = plainAddress(
		request.headers.get("x-forwarded-for")?.split(",").pop(),
	);
	const forwards =
		host === new URL(authOrigin).host && hop && hop !== forwardProbe;
	const via = forwards ? address : undefined;
	let container = via && (await containerAt(via));

	const trusted = answerWhere("trusted = 1");
	if (trusted) {
		const now =
			trusted.address === via ? container : await containerAt(trusted.address);
		const moved = container === trusted.container && via !== trusted.address;
		if (moved || (now && now !== trusted.container)) endTrust(trusted);
		else if (!via || container === trusted.container)
			return {
				state: "trusted",
				address: trusted.address,
				container: trusted.container,
			};
	}
	if (!via) return { state: "none" };
	if (container && !(await onOwnNetwork(container))) container = undefined;
	const declined =
		answerWhere(
			"address = ? AND container = ? AND trusted = 0",
			via,
			container ?? "",
		) !== undefined;
	return container
		? { state: "ask", address: via, container, declined }
		: {
				state: "advice",
				address: via,
				declined,
				otherNetwork: placeOf(via) === "other",
			};
}

function save(
	yes: boolean,
	address: string,
	container: string,
	userId: string,
): void {
	sqlite
		.transaction(() => {
			// One proxy at a time: a yes for this one ends the trust in any other.
			const other = answerWhere("trusted = 1 AND address <> ?", address);
			if (yes && other) endTrust(other);
			sqlite
				.prepare(
					"INSERT OR REPLACE INTO proxy_answers (address, container, trusted, answered_by, answered_at) VALUES (?,?,?,?,?)",
				)
				.run(address, container, Number(yes), userId, Date.now());
			auditAction(
				"ui",
				yes ? "auth.proxy.trusted" : "auth.proxy.declined",
				"ok",
				address,
			);
		})
		.immediate();
}

/** Administrators only. `peer` is the socket's address, never one from a header. */
export async function handleProxyQuestion(
	request: Request,
	peer: string | undefined,
): Promise<Response> {
	const session = await authorize(request, "server");
	if (session instanceof Response) return session;
	return runAsSignedInUser(session, async () => {
		const seen = await look(request, peer);
		if (request.method !== "POST") return Response.json(seen, { headers });
		const body = await readJson(request, 1024).catch(() => null);
		const parsed = answerSchema.safeParse(body);
		if (!parsed.success)
			return Response.json(
				{ error: "Expected yes or no" },
				{ status: 400, headers },
			);
		const { answer, address, container } = parsed.data;
		if (
			seen.state === "none" ||
			address !== seen.address ||
			container !== ("container" in seen ? seen.container : undefined) ||
			(answer === "yes" && seen.state !== "ask")
		)
			return Response.json(
				{
					error:
						"This has changed since you opened the page. Reload, then look again.",
				},
				{ status: 409, headers },
			);
		save(answer === "yes", address, container ?? "", session.user.id);
		return Response.json(await look(request, peer), { headers });
	});
}
