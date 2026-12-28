import {
	Check,
	Copy,
	KeyRound,
	Plus,
	RefreshCw,
	Shield,
	Trash2,
	X,
} from "lucide-react";
import {
	type FormEvent,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select";
import { authClient } from "#/lib/auth-client";
import { assertOnlineForWrite, useOnlineStatus } from "#/lib/offline-status";
import { sessionFetch } from "#/lib/owner-request";
import { useWorkspaceSession } from "#/lib/session-reauth";
import { FreshSessionDialog, isFreshSessionError } from "./fresh-session";
import { OfflineReadOnlyNotice } from "./offline-notice";

export type AgentKeyScope = "read" | "propose";

export interface AgentKeySummary {
	id: string;
	name: string;
	maskedKey: string;
	prefix: string | null;
	scope: AgentKeyScope;
	enabled: boolean;
	createdAt: string;
	expiresAt: string | null;
	lastRequest: string | null;
}

interface ListResponse {
	keys: AgentKeySummary[];
}

interface CreateResponse {
	key: AgentKeySummary;
	secret: string;
}

interface IssuedKey {
	id: string;
	name: string;
	scope: AgentKeyScope;
	expiresAt: string | null;
	secret: string;
}

const endpoint = "/api/agent-keys";

const expiryOptions = [
	{ value: "1", label: "1 day" },
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days (recommended)" },
	{ value: "90", label: "90 days" },
	{ value: "365", label: "365 days" },
] as const;

const scopeDescriptions: Record<AgentKeyScope, string> = {
	read: "Read hosts, services, routes and operational notes. Cannot change or propose anything.",
	propose:
		"Read access plus proposals for your approval. Never approves or enters owner routes.",
};

function formatDate(value: string | null): string {
	if (!value) return "Never";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleDateString();
}

function isExpired(value: string | null): boolean {
	if (!value) return false;
	const time = new Date(value).getTime();
	return !Number.isNaN(time) && time <= Date.now();
}

async function agentKeysRequest<T>(
	method: "GET" | "POST" | "DELETE",
	body?: unknown,
): Promise<T> {
	if (method !== "GET") assertOnlineForWrite();
	const response = await sessionFetch(endpoint, {
		method,
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		headers:
			body === undefined ? undefined : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (!response.ok) throw response;
	return response.json() as Promise<T>;
}

/** Owner-only scoped MCP API key issuer and revocation panel using session cookies. */
export function AgentKeys() {
	const nameId = useId();
	const scopeId = useId();
	const expiryId = useId();

	const [keys, setKeys] = useState<AgentKeySummary[]>([]);
	const [loading, setLoading] = useState(true);
	const online = useOnlineStatus();
	const [busyState, setBusy] = useState(false);
	const busy = busyState || !online;
	const [unauthorized, setUnauthorized] = useState(false);
	const [notice, setNotice] = useState("");

	const [name, setName] = useState("");
	const [scope, setScope] = useState<AgentKeyScope>("read");
	const [expiresInDays, setExpiresInDays] = useState("30");

	const [issued, setIssued] = useState<IssuedKey | null>(null);
	const [copied, setCopied] = useState<"secret" | "header" | null>(null);
	const session = useWorkspaceSession(authClient.useSession().data);
	/** What was refused because the sign-in is too old; it goes on once the person signed in again. */
	const [freshRetry, setFreshRetry] = useState<() => Promise<void>>();
	/** A new key shows its secret here once, so nothing is created after the person left. */
	const here = useRef(true);
	useEffect(() => {
		here.current = true;
		return () => {
			here.current = false;
		};
	}, []);

	const load = useCallback(async () => {
		setLoading(true);
		setNotice("");
		try {
			const data = await agentKeysRequest<ListResponse>("GET");
			setKeys(data.keys);
			setUnauthorized(false);
		} catch (error) {
			if (
				error instanceof Response &&
				(error.status === 401 || error.status === 403)
			) {
				setUnauthorized(true);
				setKeys([]);
			} else {
				setNotice("Could not load MCP keys. Try reloading.");
			}
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function copyText(value: string, kind: "secret" | "header") {
		try {
			await navigator.clipboard.writeText(value);
			setCopied(kind);
			window.setTimeout(() => {
				setCopied((current) => (current === kind ? null : current));
			}, 2000);
		} catch {
			setNotice("Clipboard access was blocked. Copy the key manually.");
		}
	}

	/** Say why the hub refused a change; after a too old sign-in it can still go on. */
	async function refused(
		error: unknown,
		retry: () => Promise<void>,
		signInAgain: string,
		otherwise: string,
	) {
		const status = error instanceof Response ? error.status : undefined;
		if (!(error instanceof Response) || (status !== 401 && status !== 403)) {
			setNotice(otherwise);
			return;
		}
		const body = (await error.json().catch(() => null)) as {
			error?: unknown;
		} | null;
		if (isFreshSessionError(body)) {
			setNotice(signInAgain);
			setFreshRetry(() => retry);
		} else if (/impersonated/i.test(String(body?.error))) {
			setNotice("Stop impersonating to create or revoke keys.");
		} else setUnauthorized(true);
	}

	async function createKey(trimmed: string) {
		setBusy(true);
		setNotice("");
		try {
			const data = await agentKeysRequest<CreateResponse>("POST", {
				name: trimmed,
				scope,
				expiresInDays: Number(expiresInDays),
			});
			setIssued({
				id: data.key.id,
				name: data.key.name,
				scope: data.key.scope,
				expiresAt: data.key.expiresAt,
				secret: data.secret,
			});
			setKeys((current) => [
				data.key,
				...current.filter((item) => item.id !== data.key.id),
			]);
			setName("");
			setScope("read");
			setExpiresInDays("30");
			setCopied(null);
			setNotice("MCP key created. Copy it now before dismissing.");
		} catch (error) {
			await refused(
				error,
				() => createKey(trimmed),
				"Sign in again to create this key.",
				"Could not create MCP key. Check the name and expiry.",
			);
		} finally {
			setBusy(false);
		}
	}

	async function handleCreate(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const trimmed = name.trim();
		if (trimmed && !busy) await createKey(trimmed);
	}

	async function handleRevoke(item: AgentKeySummary) {
		if (busy) return;
		if (
			!window.confirm(
				`Revoke "${item.name}"? Any MCP agent using this key will lose access immediately.`,
			)
		) {
			return;
		}
		await revokeKey(item);
	}

	async function revokeKey(item: AgentKeySummary) {
		setBusy(true);
		setNotice("");
		try {
			await agentKeysRequest<{ ok: true; id: string }>("DELETE", {
				id: item.id,
			});
			setKeys((current) => current.filter((entry) => entry.id !== item.id));
			setIssued((current) => (current?.id === item.id ? null : current));
			setNotice(`Revoked "${item.name}".`);
		} catch (error) {
			await refused(
				error,
				() => revokeKey(item),
				`Sign in again to revoke "${item.name}". It still works until then.`,
				"Could not revoke key. Reload the list and try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	if (unauthorized) {
		return (
			<section className="hub-card space-y-3">
				<div className="hub-row">
					<span className="hub-icon bg-accent text-primary">
						<Shield aria-hidden />
					</span>
					<div className="min-w-0">
						<h2 className="hub-heading">Scoped MCP keys</h2>
						<p className="hub-caption">
							Sign in with your owner account to issue or revoke MCP keys.
							Machine keys can never access owner settings or approvals.
						</p>
					</div>
				</div>
			</section>
		);
	}

	return (
		<div className="space-y-5">
			{freshRetry && session && (
				<FreshSessionDialog
					email={session.user.email}
					onCancel={() => setFreshRetry(undefined)}
					onVerified={async () => {
						if (!here.current) return;
						setFreshRetry(undefined);
						await freshRetry();
					}}
				/>
			)}
			<section className="hub-card space-y-4">
				<header className="flex flex-wrap items-start justify-between gap-3">
					<div className="hub-row">
						<span className="hub-icon bg-accent text-primary">
							<KeyRound aria-hidden />
						</span>
						<div className="min-w-0">
							<h2 className="hub-heading">Issue MCP key</h2>
							<p className="hub-caption">
								Scoped machine credentials for{" "}
								<code className="text-foreground">/mcp</code>. Keys cannot
								approve changes or sign in as the owner.
							</p>
						</div>
					</div>
					<Button
						type="button"
						variant="outline"
						className="h-11"
						disabled={loading || busy}
						onClick={() => void load()}
					>
						<RefreshCw aria-hidden />
						Refresh
					</Button>
				</header>

				<OfflineReadOnlyNotice message="Creating or revoking agent keys is disabled while offline." />

				<form
					className="space-y-4"
					autoComplete="off"
					onSubmit={(event) => void handleCreate(event)}
				>
					<fieldset className="space-y-4" disabled={busy}>
						<div className="space-y-2">
							<Label htmlFor={nameId}>Key name</Label>
							<Input
								id={nameId}
								name="name"
								required
								maxLength={32}
								className="h-11"
								placeholder="Claude Desktop, Cursor, Home agent"
								value={name}
								onChange={(event) => setName(event.target.value)}
							/>
						</div>

						<div className="grid gap-4 sm:grid-cols-2">
							<div className="space-y-2">
								<Label htmlFor={scopeId}>Scope</Label>
								<Select
									value={scope}
									onValueChange={(value) => {
										if (value === "read" || value === "propose") {
											setScope(value);
										}
									}}
								>
									<SelectTrigger id={scopeId} className="h-11 w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="read">
											Read only (recommended)
										</SelectItem>
										<SelectItem value="propose">Read + propose only</SelectItem>
									</SelectContent>
								</Select>
							</div>

							<div className="space-y-2">
								<Label htmlFor={expiryId}>Expires in</Label>
								<Select value={expiresInDays} onValueChange={setExpiresInDays}>
									<SelectTrigger id={expiryId} className="h-11 w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{expiryOptions.map((option) => (
											<SelectItem key={option.value} value={option.value}>
												{option.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						</div>

						<p className="hub-caption">{scopeDescriptions[scope]}</p>

						<div className="flex flex-wrap items-center justify-between gap-3">
							<p className="hub-caption">
								Shown once on creation. Revoke any time.
							</p>
							<Button
								type="submit"
								className="h-11"
								disabled={busy || !name.trim()}
							>
								<Plus aria-hidden />
								Create key
							</Button>
						</div>
					</fieldset>
				</form>
			</section>

			{notice && (
				<output className="block text-sm text-(--ancharr-warning)">
					{notice}
				</output>
			)}

			{issued && (
				<section
					className="hub-card space-y-3 border-primary/50"
					aria-live="polite"
				>
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div>
							<h3 className="hub-heading text-base">
								Copy "{issued.name}" now
							</h3>
							<p className="hub-caption">
								This secret is shown once and is stored hashed on the server.
								{issued.expiresAt &&
									` Expires ${formatDate(issued.expiresAt)}.`}
							</p>
						</div>
						<span
							className={
								issued.scope === "propose" ? "hub-status warn" : "hub-status"
							}
						>
							{issued.scope === "propose" ? "Propose only" : "Read only"}
						</span>
					</div>

					<div className="rounded-lg border border-border bg-background p-3 font-mono text-sm break-all select-all">
						{issued.secret}
					</div>

					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							className="h-11"
							onClick={() => void copyText(issued.secret, "secret")}
						>
							{copied === "secret" ? (
								<Check aria-hidden />
							) : (
								<Copy aria-hidden />
							)}
							{copied === "secret" ? "Copied key" : "Copy key"}
						</Button>
						<Button
							type="button"
							variant="outline"
							className="h-11"
							onClick={() =>
								void copyText(
									`Authorization: Bearer ${issued.secret}`,
									"header",
								)
							}
						>
							{copied === "header" ? (
								<Check aria-hidden />
							) : (
								<Copy aria-hidden />
							)}
							{copied === "header" ? "Copied header" : "Copy Bearer header"}
						</Button>
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							onClick={() => {
								setIssued(null);
								setCopied(null);
							}}
						>
							<X aria-hidden />
							Done, hide key
						</Button>
					</div>
				</section>
			)}

			<section className="hub-card space-y-3">
				<header className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 className="hub-heading">Active keys</h2>
						<p className="hub-caption">
							Only keys listed below can connect to /mcp.
						</p>
					</div>
					<span className="hub-caption">
						{loading
							? "Loading…"
							: `${keys.length} ${keys.length === 1 ? "key" : "keys"}`}
					</span>
				</header>

				{!loading && keys.length === 0 ? (
					<p className="hub-caption py-2">
						No scoped MCP keys yet. Issue a read-only key above to connect an
						agent.
					</p>
				) : (
					<div className="divide-y divide-border">
						{keys.map((item) => {
							const expired = isExpired(item.expiresAt);
							return (
								<div
									key={item.id}
									className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-0"
								>
									<div className="min-w-0 space-y-1">
										<div className="flex flex-wrap items-center gap-2">
											<strong className="truncate font-medium">
												{item.name}
											</strong>
											<code className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-(--ancharr-secondary)">
												{item.maskedKey}
											</code>
											<span
												className={
													expired || !item.enabled
														? "hub-status warn"
														: item.scope === "propose"
															? "hub-status warn"
															: "hub-status"
												}
											>
												{expired
													? "Expired"
													: !item.enabled
														? "Disabled"
														: item.scope === "propose"
															? "Propose only"
															: "Read only"}
											</span>
										</div>
										<p className="hub-caption">
											Created {formatDate(item.createdAt)} · Expires{" "}
											{formatDate(item.expiresAt)} · Last used{" "}
											{formatDate(item.lastRequest)}
										</p>
									</div>

									<Button
										type="button"
										variant="ghost"
										className="h-11"
										disabled={busy}
										onClick={() => void handleRevoke(item)}
									>
										<Trash2 aria-hidden />
										Revoke
									</Button>
								</div>
							);
						})}
					</div>
				)}
			</section>
		</div>
	);
}
