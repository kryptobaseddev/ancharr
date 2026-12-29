import { KeyRound, Plus, ShieldCheck, Trash2 } from "lucide-react";
import {
	type FormEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import { authClient } from "#/lib/auth-client";
import { useAuthMethods } from "#/lib/auth-methods";
import { assertOnlineForWrite, useOnlineStatus } from "#/lib/offline-status";
import { sessionFetch } from "#/lib/owner-request";
import { useWorkspaceSession } from "#/lib/session-reauth";
import { FreshSessionDialog, isFreshSessionError } from "./fresh-session";
import { OfflineReadOnlyNotice } from "./offline-notice";

export type OAuthClient = {
	client_id: string;
	client_name: string | null;
	disabled: boolean;
	created_at: string | null;
	application_type: string | null;
	token_endpoint_auth_method: string | null;
	redirect_uris: string[];
	grant_types: string[];
	scopes: string[];
	resources: string[];
	dpop_bound_access_tokens: boolean;
	requires_consent: boolean;
};

type CreatedClient = { client_id: string; client_secret?: string };
const endpoint = "/api/admin/oauth-clients";
const origin = typeof window === "undefined" ? "" : window.location.origin;
const resource = `${origin}/api/oauth/resource`;
const mcpResource = `${origin}/mcp`;

async function request(
	method: "GET" | "POST" | "PATCH" | "DELETE",
	body?: unknown,
): Promise<Response> {
	if (method !== "GET") assertOnlineForWrite();
	const response = await sessionFetch(endpoint, {
		method,
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		headers: body ? { "Content-Type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	if (!response.ok) throw response;
	return response;
}

/** Owner-only OAuth client and resource administration using fresh session cookies. */
export function OAuthClientsAdmin() {
	const methods = useAuthMethods();
	const [clients, setClients] = useState<OAuthClient[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [issued, setIssued] = useState<CreatedClient | null>(null);
	const [freshRetry, setFreshRetry] = useState<() => Promise<void>>();
	const online = useOnlineStatus();
	const session = useWorkspaceSession(authClient.useSession().data);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const load = useCallback(async () => {
		setLoading(true);
		setNotice("");
		try {
			const response = await request("GET");
			const data = (await response.json()) as { clients: OAuthClient[] };
			setClients(data.clients);
		} catch {
			setNotice("Could not load OAuth clients. Try reloading.");
		} finally {
			setLoading(false);
		}
	}, []);
	useEffect(() => {
		if (methods.oauthProvider) void load();
		else setLoading(false);
	}, [load, methods.oauthProvider]);

	async function handleError(
		error: unknown,
		retry: () => Promise<void>,
		fallback: string,
	) {
		if (
			error instanceof Response &&
			(error.status === 401 || error.status === 403)
		) {
			const body = (await error.json().catch(() => null)) as {
				error?: unknown;
			} | null;
			if (isFreshSessionError(body)) {
				setNotice("Sign in again to manage OAuth clients.");
				setFreshRetry(() => retry);
				return;
			}
			if (/impersonated/i.test(String(body?.error))) {
				setNotice("Stop impersonating to manage OAuth clients.");
				return;
			}
		}
		setNotice(fallback);
	}

	async function create(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || !online) return;
		const formElement = event.currentTarget;
		const form = new FormData(formElement);
		const linked = form.get("linked") === "on";
		const mcp = String(form.get("mcp") ?? "");
		const body = {
			client_name: String(form.get("client_name") ?? "").trim(),
			redirect_uris: String(form.get("redirect_uris") ?? "")
				.split(/\s+/)
				.filter(Boolean),
			token_endpoint_auth_method: String(form.get("auth_method")),
			grant_types: ["authorization_code", "refresh_token"],
			resources: [...(linked ? [resource] : []), ...(mcp ? [mcpResource] : [])],
			scope: [
				"openid",
				"profile",
				"email",
				"offline_access",
				...(linked ? ["ancharr:read"] : []),
				...(mcp ? ["ancharr:mcp:read"] : []),
				...(mcp === "propose" ? ["ancharr:mcp:propose"] : []),
			].join(" "),
			dpop_bound_access_tokens: form.get("dpop") === "on",
			skip_consent: form.get("skip_consent") === "on",
		};
		const run = async () => {
			setBusy(true);
			setNotice("");
			try {
				const response = await request("POST", body);
				const created = (await response.json()) as CreatedClient;
				if (created.client_secret) setIssued(created);
				formElement.reset();
				setNotice(
					"OAuth client created. Consent remains required for resources.",
				);
				await load();
			} catch (error) {
				await handleError(error, run, "Could not create the OAuth client.");
			} finally {
				setBusy(false);
			}
		};
		await run();
	}

	async function end(client: OAuthClient, mode: "revoke" | "delete") {
		if (busy || !online) return;
		const name = client.client_name || client.client_id;
		if (
			!window.confirm(`${mode === "delete" ? "Delete" : "Revoke"} "${name}"?`)
		)
			return;
		const run = async () => {
			setBusy(true);
			setNotice("");
			try {
				await request(mode === "delete" ? "DELETE" : "PATCH", {
					client_id: client.client_id,
				});
				setIssued((current) =>
					current?.client_id === client.client_id ? null : current,
				);
				setNotice(`${mode === "delete" ? "Deleted" : "Revoked"} ${name}.`);
				await load();
			} catch (error) {
				await handleError(error, run, `Could not ${mode} ${name}.`);
			} finally {
				setBusy(false);
			}
		};
		await run();
	}

	if (!methods.oauthProvider) return null;

	return (
		<div className="min-w-0 space-y-5">
			{freshRetry && session && (
				<FreshSessionDialog
					email={session.user.email}
					onCancel={() => setFreshRetry(undefined)}
					onVerified={async () => {
						if (!mounted.current) return;
						setFreshRetry(undefined);
						await freshRetry();
					}}
				/>
			)}
			<section
				className="hub-card min-w-0 space-y-4"
				aria-labelledby="oauth-clients-heading"
			>
				<header className="hub-row">
					<span className="hub-icon text-primary">
						<KeyRound aria-hidden />
					</span>
					<div className="min-w-0">
						<h2 id="oauth-clients-heading" className="hub-heading">
							OAuth clients and resources
						</h2>
						<p className="hub-caption">
							Connected clients have read-only delegated access. They can never
							approve changes, run owner actions, or manage Ancharr settings.
						</p>
					</div>
				</header>
				<OfflineReadOnlyNotice message="OAuth client changes are disabled while offline." />
				<div aria-live="polite" aria-atomic="true">
					{notice && <output>{notice}</output>}
				</div>
				{issued?.client_secret && (
					<output className="block rounded-md border p-3">
						<strong className="block">Copy this client secret now</strong>
						<span className="hub-caption block">
							It will not be shown again or appear in the list.
						</span>
						<code className="block wrap-anywhere">{issued.client_secret}</code>
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							onClick={() => setIssued(null)}
						>
							Dismiss secret
						</Button>
					</output>
				)}
				<form className="grid min-w-0 grid-cols-1 gap-3" onSubmit={create}>
					<div>
						<Label htmlFor="oauth-client-name">Application name</Label>
						<Input
							id="oauth-client-name"
							name="client_name"
							className="h-11"
							maxLength={100}
							required
						/>
					</div>
					<div>
						<Label htmlFor="oauth-client-redirects">Redirect URIs</Label>
						<textarea
							id="oauth-client-redirects"
							name="redirect_uris"
							className="min-h-24 w-full rounded-md border bg-transparent p-3"
							placeholder="https://app.example.com/oauth/callback"
							required
						/>
						<p className="hub-caption">One URI per line.</p>
					</div>
					<div>
						<Label htmlFor="oauth-client-auth">Client authentication</Label>
						<select
							id="oauth-client-auth"
							name="auth_method"
							className="h-11 w-full rounded-md border bg-transparent px-3"
							defaultValue="client_secret_basic"
						>
							<option value="client_secret_basic">
								Confidential client secret
							</option>
							<option value="none">Public client with PKCE</option>
						</select>
					</div>
					<label className="flex min-h-11 items-center gap-3 text-sm">
						<input type="checkbox" name="linked" /> Link Ancharr Read-Only
						Status ({resource})
					</label>
					<div>
						<Label htmlFor="oauth-client-mcp">
							MCP server access ({mcpResource})
						</Label>
						<select
							id="oauth-client-mcp"
							name="mcp"
							className="h-11 w-full rounded-md border bg-transparent px-3"
							defaultValue=""
						>
							<option value="">None</option>
							<option value="read">Read</option>
							<option value="propose">
								Read and propose; an owner approves each change
							</option>
						</select>
					</div>
					<label className="flex min-h-11 items-center gap-3 text-sm">
						<input type="checkbox" name="dpop" /> Require DPoP-bound access
						tokens
					</label>
					<label className="flex min-h-11 items-center gap-3 text-sm">
						<input type="checkbox" name="skip_consent" /> Skip consent for an
						OIDC-only confidential web client
					</label>
					<Button className="h-11" disabled={busy || loading || !online}>
						<Plus aria-hidden /> Create OAuth client
					</Button>
				</form>
			</section>
			<section
				className="hub-card min-w-0 space-y-4"
				aria-label="Registered OAuth clients"
			>
				<h2 className="hub-heading">Registered clients</h2>
				<p className="hub-caption">
					Revoke access to keep a client out. A deleted client that may
					introduce itself can ask for access again.
				</p>
				{loading && <p className="hub-caption">Loading OAuth clients…</p>}
				{!loading && clients.length === 0 && (
					<p className="hub-caption">No OAuth clients are registered.</p>
				)}
				<div className="auth-list" aria-busy={busy}>
					{clients.map((client) => (
						<article
							key={client.client_id}
							className="auth-list-row min-w-0 space-y-3"
						>
							<div className="min-w-0">
								<h3 className="font-medium wrap-anywhere">
									{client.client_name || "Unnamed client"}
								</h3>
								<p className="hub-caption wrap-anywhere">{client.client_id}</p>
							</div>
							<div className="flex flex-wrap gap-2 text-xs">
								<span>
									{client.requires_consent
										? "Consent required"
										: "Consent skipped"}
								</span>
								{client.dpop_bound_access_tokens && <span>DPoP required</span>}
								{client.disabled && <span>Revoked</span>}
							</div>
							<p className="text-sm">
								Authentication: {client.token_endpoint_auth_method || "unknown"}
							</p>
							<p className="text-sm wrap-anywhere">
								Scopes: {client.scopes.join(" ") || "None"}
							</p>
							{client.resources.length > 0 && (
								<ul aria-label="Linked resources" className="text-sm">
									{client.resources.map((item) => (
										<li key={item} className="wrap-anywhere">
											{item}
										</li>
									))}
								</ul>
							)}
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									variant="outline"
									className="h-11"
									disabled={busy || !online || client.disabled}
									onClick={() => void end(client, "revoke")}
								>
									<ShieldCheck aria-hidden /> Revoke access
								</Button>
								<Button
									type="button"
									variant="ghost"
									className="h-11"
									disabled={busy || !online}
									onClick={() => void end(client, "delete")}
								>
									<Trash2 aria-hidden /> Delete client
								</Button>
							</div>
						</article>
					))}
				</div>
			</section>
		</div>
	);
}
