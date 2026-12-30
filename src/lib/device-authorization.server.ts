import { APIError } from "better-auth/api";
import { runInOrganization, controlSqlite as sqlite } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { isSessionFresh } from "#/lib/auth-lifecycle.server";
import {
	type AuthSession,
	auth,
	authOrigin,
	currentSessionPolicy,
	deviceAuthorizationConfig,
} from "#/lib/better-auth.server";
import {
	bindDeviceGrant,
	type DeviceCodeRow,
	normalizeUserCode,
	readDeviceClient,
	readDeviceCode,
	unbindDeviceGrant,
} from "#/lib/device-codes.server";
import {
	escapeHtml,
	html,
	mcpOrganization,
	mcpRefused,
	resourceItems,
	scopeText,
} from "#/lib/oauth-consent.server";
import {
	ancharrMcpResource,
	enforceMcpAuthorizationPolicy,
	mcpProposeScope,
} from "#/lib/oauth-provider-policy.server";
import { wrongDeviceCodes as wrongCodes } from "#/lib/rate-limit.server";

const refusal = (title: string, status: number, detail = "") =>
	html(
		`<section role="alert" aria-labelledby="problem-heading"><h1 id="problem-heading">${title}</h1>${detail && `<p>${detail}</p>`}</section>`,
		status,
	);

const notFound = () => refusal("Not found", 404);

/** Where a person types the code. A wrong one comes back here, named as the field's error. */
function entryForm(error = "", status = 200): Response {
	return html(
		`<h1 id="device-heading">Connect a device</h1><p id="code-help">Enter the code your device is showing. Do this only for a device you have with you and started yourself.</p>${error && `<p id="code-error" role="alert">${error}</p>`}<form method="get" action="/device" aria-labelledby="device-heading"><label class="wide" for="user-code">Code from your device</label><input id="user-code" name="user_code" type="text" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" aria-describedby="code-help${error && " code-error"}"${error && ' aria-invalid="true"'}><button type="submit" value="true">Continue</button></form>`,
		status,
	);
}

const unknownCode = () =>
	entryForm(
		"That code is not valid or no longer works. Check the device and enter its code again, or start again on the device to get a new one.",
		400,
	);

/** The person who may decide: a real, signed-in account acting for itself in this browser. */
async function approver(request: Request): Promise<AuthSession | Response> {
	const session = await authorize(request, "account");
	if (session instanceof Response) {
		if (session.status === 401)
			return html(
				`<section aria-labelledby="sign-in-heading"><h1 id="sign-in-heading">Sign in first</h1><p>Sign in to Ancharr in this browser, then open this page again and enter the code from your device.</p><p><a href="/">Sign in to Ancharr</a></p></section>`,
				401,
			);
		const { error } = (await session.json()) as { error: string };
		return refusal("Connection refused", session.status, escapeHtml(error));
	}
	if (session.session.impersonatedBy)
		return refusal(
			"Connection refused",
			403,
			"An administrator viewing another account cannot connect devices to it.",
		);
	return session;
}

type Pending = {
	code: string;
	row: DeviceCodeRow;
	/** The name an owner gave this client; a device never names itself. */
	name: string;
	/** What the code becomes once approved. */
	output: "session" | "oauth";
	organization?: { id: string; name: string };
};

/** The pending request behind a typed code, once it is this person's to decide. */
async function pendingRequest(
	request: Request,
	person: AuthSession,
	entered: string,
): Promise<Pending | Response> {
	const userId = person.user.id;
	if (wrongCodes(userId))
		return refusal(
			"Too many attempts",
			429,
			"Wait a minute, then enter the code again.",
		);
	const code = normalizeUserCode(entered);
	if (!code) return unknownCode();
	try {
		// The first signed-in person to open a code holds it; nobody else can then decide it.
		const { status } = await auth.api.deviceVerify({
			headers: request.headers,
			query: { user_code: code },
		});
		if (status !== "pending") return unknownCode();
	} catch (error) {
		if (!(error instanceof APIError)) throw error;
		return error.statusCode === 403
			? refusal(
					"Connection refused",
					403,
					"This session cannot connect devices.",
				)
			: unknownCode();
	}
	const row = readDeviceCode(sqlite, "userCode", code);
	if (!row || row.status !== "pending" || row.userId !== userId)
		return unknownCode();
	wrongCodes.undo(userId);
	if (!row.oauthClientId)
		return row.clientId &&
			deviceAuthorizationConfig.sessionClients.includes(row.clientId)
			? { code, row, name: row.clientId, output: "session" }
			: unknownCode();
	// Only a client an owner added for devices, and only while scoped device access is switched on.
	const client = deviceAuthorizationConfig.oauth
		? readDeviceClient(sqlite, row.oauthClientId)
		: undefined;
	if (!client?.device) return refusal("Unknown application", 404);
	const mcpResource = ancharrMcpResource(authOrigin);
	// The stored request is held to the same rule as the one that asked: no MCP scope without the
	// MCP server named, so nobody approves MCP access without the organization check below.
	try {
		enforceMcpAuthorizationPolicy(mcpResource, {
			scope: row.scopes.join(" "),
			resource: row.resources,
		});
	} catch (error) {
		if (!(error instanceof APIError)) throw error;
		return refusal(
			"Connection refused",
			400,
			"This request asks for access it cannot have. Start again on the device.",
		);
	}
	const mcp = row.resources.includes(mcpResource);
	const organization = mcp ? mcpOrganization(person) : undefined;
	if (mcp && !organization) return mcpRefused();
	return {
		code,
		row,
		name: client.name || row.oauthClientId,
		output: "oauth",
		organization,
	};
}

function reviewPage(
	person: AuthSession,
	{ code, row, name, output, organization }: Pending,
	error = "",
	status = 200,
): Response {
	const minutes = Math.max(
		1,
		Math.round((row.expiresAtMs - Date.now()) / 60_000),
	);
	const gets =
		output === "session"
			? `<section aria-labelledby="gets-heading"><h2 id="gets-heading">What the device gets</h2><p><strong>A full sign-in.</strong> The device is signed in as you and can do everything you can do in Ancharr, until that session is signed out.</p></section>`
			: `<section aria-labelledby="gets-heading"><h2 id="gets-heading">It asks to</h2><ul>${row.scopes
					.map(
						(scope) =>
							`<li>${escapeHtml(scopeText[scope] ?? scope)}<br><code>${escapeHtml(scope)}</code></li>`,
					)
					.join("")}</ul></section>${resourceItems(
					new URLSearchParams(
						row.resources.map((resource) => ["resource", resource]),
					),
					row.oauthClientId ?? "",
				)}${organization ? `<p>Organization: <strong>${escapeHtml(organization.name)}</strong></p>` : ""}<p class="boundary">${
					row.scopes.includes(mcpProposeScope)
						? "<strong>Approval boundary.</strong> A connected device can never approve changes, run owner actions, or manage Ancharr settings. What it proposes waits for an owner."
						: "<strong>Read-only boundary.</strong> A connected device can never approve changes, run owner actions, or manage Ancharr settings."
				}</p>`;
	return html(
		`<h1>Connect “${escapeHtml(name)}” to your Ancharr account?</h1>${error && `<p id="confirm-error" role="alert">${error}</p>`}<section aria-labelledby="code-heading"><h2 id="code-heading">Code on the device</h2><p class="code">${code.slice(0, 4)}-${code.slice(4)}</p><p class="note">This code works for about ${minutes} more minute${minutes === 1 ? "" : "s"}. If it runs out, start again on the device to get a new one.</p></section><p class="boundary"><strong>Check the device first.</strong> Approve only if you started this yourself and the device in front of you shows this exact code. If someone sent you this page, or asked you to enter or approve a code, choose Deny. Nobody from Ancharr will ever ask you to do this.</p>${gets}<p class="note">Signed in as ${escapeHtml(person.user.email)}</p><form method="post" action="/device"><input type="hidden" name="user_code" value="${code}">${organization ? `<input type="hidden" name="organization" value="${escapeHtml(organization.id)}">` : ""}<label class="wide" for="confirm"><input id="confirm" type="checkbox" name="confirm" value="1" required${error && ' aria-invalid="true" aria-describedby="confirm-error"'}><span>I started this, and my device shows this code.</span></label><button type="submit" name="accept" value="false" formnovalidate>Deny</button><button type="submit" name="accept" value="true">Approve</button></form>`,
		status,
	);
}

const finished = (title: string, detail: string) =>
	html(
		`<section role="status" aria-labelledby="done-heading"><h1 id="done-heading">${title}</h1><p>${detail}</p></section>`,
	);

/** Ask for the code, or show what the device behind it asks for. Nothing is approved by opening a link. */
export async function handleDevicePage(request: Request): Promise<Response> {
	if (!deviceAuthorizationConfig.enabled) return notFound();
	const person = await approver(request);
	if (person instanceof Response) return person;
	const entered = new URL(request.url).searchParams.get("user_code");
	if (entered === null) return entryForm();
	const pending = await pendingRequest(request, person, entered);
	return pending instanceof Response ? pending : reviewPage(person, pending);
}

/**
 * What a person allowed this client, kept where they can see and end it. A request within what they
 * already allowed changes nothing; a wider one widens it, which ends the client's older tokens.
 * Returns how to take the change back, when it made one.
 */
async function recordConsent(
	userId: string,
	clientId: string,
	{ scopes, resources }: DeviceCodeRow,
): Promise<(() => void) | undefined> {
	const { adapter } = await auth.$context;
	const found = await adapter.findOne<{
		id: string;
		scopes: string[] | null;
		resources: string[] | null;
	}>({
		model: "oauthConsent",
		where: [
			{ field: "clientId", value: clientId },
			{ field: "userId", value: userId },
		],
	});
	const now = new Date();
	if (!found) {
		const created: { id?: unknown } = await adapter.create({
			model: "oauthConsent",
			data: {
				clientId,
				userId,
				scopes,
				resources: resources.length ? resources : undefined,
				createdAt: now,
				updatedAt: now,
			},
		});
		const { id } = created;
		return typeof id === "string"
			? () => {
					sqlite.prepare("DELETE FROM oauthConsent WHERE id = ?").run(id);
				}
			: undefined;
	}
	const allScopes = [...new Set([...(found.scopes ?? []), ...scopes])];
	const allResources = [...new Set([...(found.resources ?? []), ...resources])];
	if (
		allScopes.length === (found.scopes ?? []).length &&
		allResources.length === (found.resources ?? []).length
	)
		return undefined;
	const before = sqlite
		.prepare("SELECT scopes, resources FROM oauthConsent WHERE id = ?")
		.get(found.id) as
		| { scopes: string | null; resources: string | null }
		| undefined;
	await adapter.update({
		model: "oauthConsent",
		where: [{ field: "id", value: found.id }],
		update: {
			scopes: allScopes,
			resources: allResources.length ? allResources : null,
			updatedAt: now,
		},
	});
	return (
		before &&
		(() => {
			sqlite
				.prepare(
					"UPDATE oauthConsent SET scopes = ?, resources = ? WHERE id = ?",
				)
				.run(before.scopes, before.resources, found.id);
		})
	);
}

/** Approve or deny from the page's own form: same origin, signed in, and the code confirmed. */
export async function handleDeviceDecision(
	request: Request,
): Promise<Response> {
	if (!deviceAuthorizationConfig.enabled) return notFound();
	// A browser says where a form came from; anything but this page's own origin is refused.
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin")
		return refusal("Connection refused", 403, "Cross-site request refused");
	const person = await approver(request);
	if (person instanceof Response) return person;
	const form = await request.formData().catch(() => undefined);
	const entered = form?.get("user_code");
	const accept = form?.get("accept");
	if (
		!form ||
		typeof entered !== "string" ||
		(accept !== "true" && accept !== "false")
	)
		return unknownCode();
	const pending = await pendingRequest(request, person, entered);
	if (pending instanceof Response) return pending;
	const { code, row, output, organization } = pending;
	const client = row.oauthClientId ?? row.clientId ?? undefined;
	// In the log of the organization the device gets into, when it is for one.
	const record = (decision: "approve" | "deny") =>
		runAsSignedInUser(person, () => {
			const write = (target = client) =>
				auditAction("ui", `device_authorization.${decision}`, "ok", target);
			if (!organization) return write();
			try {
				runInOrganization(organization.id, () => write());
			} catch {
				// Its log cannot be written, most likely because it was just deleted. The decision was made, so it is still recorded.
				write(`${client} (unavailable organization ${organization.id})`);
			}
		});
	const body = { userCode: code };
	try {
		if (accept === "false") {
			await auth.api.deviceDeny({ headers: request.headers, body });
			record("deny");
			return finished(
				"Denied",
				"Nothing was shared with the device. You can close this page.",
			);
		}
		if (form.get("confirm") !== "1")
			return reviewPage(
				person,
				pending,
				"Tick the box to say your device shows this code, or choose Deny.",
				400,
			);
		// A session is everything this person can do, so it takes a recent sign-in to hand one out.
		if (
			output === "session" &&
			!isSessionFresh(person.session.createdAt, currentSessionPolicy().freshAge)
		)
			return refusal(
				"Sign in again first",
				403,
				"Signing a device in takes a recent sign-in. Sign out, sign in again, then enter the code from your device.",
			);
		if (organization && form.get("organization") !== organization.id)
			return refusal(
				"Connection refused",
				409,
				"Another organization is open now.",
			);
		let undoConsent: (() => void) | undefined;
		if (row.oauthClientId) {
			undoConsent = await recordConsent(person.user.id, row.oauthClientId, row);
			bindDeviceGrant(
				sqlite,
				row,
				person.user.id,
				row.oauthClientId,
				person.session.id,
				organization?.id,
			);
		}
		try {
			await auth.api.deviceApprove({ headers: request.headers, body });
		} catch (error) {
			// This request approved nothing, so nothing it recorded stays: the grant goes and the
			// consent is as it was. Unless the same person's other click approved the code a moment
			// earlier; that approval rests on the same grant and consent, and keeps them.
			const now = readDeviceCode(sqlite, "deviceCode", row.deviceCode);
			if (
				row.oauthClientId &&
				(now?.status !== "approved" || now.userId !== person.user.id)
			) {
				unbindDeviceGrant(sqlite, row.deviceCode);
				undoConsent?.();
			}
			throw error;
		}
		record("approve");
		return finished(
			"Approved",
			"Go back to your device. It finishes on its own in a few seconds, and you can close this page.",
		);
	} catch (error) {
		if (error instanceof APIError)
			return refusal("Connection refused", error.statusCode);
		throw error;
	}
}
