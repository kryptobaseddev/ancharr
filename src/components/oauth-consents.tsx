import { ShieldCheck, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "#/components/ui/button";
import { assertOnlineForWrite, useOnlineStatus } from "#/lib/offline-status";
import { sessionFetch } from "#/lib/owner-request";

export type OAuthConsent = {
	consent_id: string;
	client_id: string;
	client_name: string | null;
	scopes: string[];
	resources: string[];
	offline_access: boolean;
	dpop_bound_access_tokens: boolean;
	active_token_count: number;
	active_expires_at: string | null;
	updated_at: string | null;
};

const endpoint = "/api/account/oauth-consents";
const scopeLabels: Record<string, string> = {
	openid: "Confirm your identity",
	profile: "Read your name and picture",
	email: "Read your email address",
	offline_access: "Keep access while you are away",
	"ancharr:read": "Read that Ancharr is there and what this access allows",
	"ancharr:mcp:read":
		"Read the organization's knowledge base and agent readings",
	"ancharr:mcp:propose": "Propose changes for an owner to approve",
};

async function request(method: "GET" | "DELETE", body?: unknown) {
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

/** Connected OAuth applications and their delegated, revocable access. */
export function OAuthConsents() {
	const [items, setItems] = useState<OAuthConsent[]>();
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const online = useOnlineStatus();
	const load = useCallback(async () => {
		setError("");
		try {
			const response = await request("GET");
			const data = (await response.json()) as { consents: OAuthConsent[] };
			setItems(data.consents);
		} catch {
			setError("Could not load connected applications. Try reloading.");
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	async function revoke(item: OAuthConsent) {
		if (busy || !online) return;
		const name = item.client_name || item.client_id;
		if (
			!window.confirm(
				`Revoke "${name}"? Its access and refresh tokens will stop working immediately.`,
			)
		)
			return;
		setBusy(true);
		setError("");
		setNotice("");
		try {
			await request("DELETE", {
				client_id: item.client_id,
				consent_id: item.consent_id,
			});
			setItems((current) =>
				current?.filter((entry) => entry.consent_id !== item.consent_id),
			);
			setNotice(`Revoked access for ${name}.`);
		} catch {
			setError(`Could not revoke ${name}. It still has access; try again.`);
		} finally {
			setBusy(false);
		}
	}

	return (
		<section
			className="hub-card auth-settings-section"
			aria-labelledby="connected-apps-heading"
		>
			<header>
				<span className="hub-icon text-primary">
					<ShieldCheck aria-hidden />
				</span>
				<div>
					<h2 id="connected-apps-heading" className="hub-heading">
						Connected applications
					</h2>
					<p className="hub-caption">
						OAuth apps can do only what is shown here. They can never approve
						changes, run owner actions, or manage Ancharr settings.
					</p>
					<p className="hub-caption">
						Applications an owner trusts sign you in without asking and are not
						listed here. Only an owner can end those.
					</p>
				</div>
			</header>
			<div aria-live="polite" aria-atomic="true">
				{notice && <output className="auth-success">{notice}</output>}
			</div>
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
			{items === undefined && !error && (
				<p className="hub-caption">Loading connected applications…</p>
			)}
			{items?.length === 0 && (
				<p className="hub-caption">You have not allowed any application.</p>
			)}
			<div className="auth-list" aria-busy={busy}>
				{items?.map((item) => (
					<article
						className="auth-list-row min-w-0 space-y-3"
						key={item.consent_id}
					>
						<div className="min-w-0">
							<h3 className="font-medium wrap-anywhere">
								{item.client_name || "Unnamed application"}
							</h3>
							<p className="hub-caption wrap-anywhere">
								Client ID: {item.client_id}
							</p>
						</div>
						<ul className="space-y-1 text-sm" aria-label="Granted scopes">
							{item.scopes.map((scope) => (
								<li key={scope}>
									<span>{scopeLabels[scope] ?? scope}</span>{" "}
									<code className="text-xs">{scope}</code>
								</li>
							))}
						</ul>
						{item.resources.length > 0 && (
							<ul
								className="space-y-1 text-sm"
								aria-label="Authorized resources"
							>
								{item.resources.map((resource) => (
									<li key={resource}>
										Resource: <code className="wrap-anywhere">{resource}</code>
									</li>
								))}
							</ul>
						)}
						<div className="flex flex-wrap gap-2 text-xs">
							{item.offline_access && <span>Offline access</span>}
							{item.dpop_bound_access_tokens && <span>DPoP-bound</span>}
							<span>{`${item.active_token_count} active ${
								item.active_token_count === 1 ? "token" : "tokens"
							}`}</span>
						</div>
						{item.active_expires_at && (
							<p className="hub-caption">
								Active access lasts until{" "}
								{new Date(item.active_expires_at).toLocaleString()}
							</p>
						)}
						<Button
							type="button"
							variant="outline"
							className="h-11"
							disabled={busy || !online}
							onClick={() => void revoke(item)}
						>
							<Trash2 aria-hidden /> Revoke access
						</Button>
					</article>
				))}
			</div>
		</section>
	);
}
