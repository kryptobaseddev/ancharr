import type { AgentKeySummary } from "./agent-keys";

export function activeAgentKeys(
	keys: AgentKeySummary[],
	now = Date.now(),
): AgentKeySummary[] {
	return keys.filter((key) => {
		if (!key.enabled) return false;
		if (!key.expiresAt) return true;
		const expires = Date.parse(key.expiresAt);
		return Number.isFinite(expires) && expires > now;
	});
}

/** Mode and active-key count for the Hub AI MCP row and page subtitle. */
export function mcpAccessSummary({
	keys,
	loading = false,
	failed = false,
	now,
}: {
	keys: AgentKeySummary[];
	loading?: boolean;
	failed?: boolean;
	now?: number;
}): string {
	if (loading) return "Loading MCP mode and active keys…";
	if (failed) return "MCP mode and active-key count unavailable";
	const active = activeAgentKeys(keys, now);
	if (active.length === 0) return "0 active keys · No external MCP access";
	const mode = active.some((key) => key.scope === "propose")
		? "Read + propose"
		: "Read only";
	return `${mode} · ${active.length} active ${active.length === 1 ? "key" : "keys"}`;
}

/** Whether any active key permits this tool; proposal tools require proposal scope. */
export function agentToolPermission(
	risk: "read" | "write",
	active: AgentKeySummary[],
): { label: "Allowed" | "Blocked"; detail: string } {
	if (active.length === 0)
		return { label: "Blocked", detail: "No active MCP keys" };
	if (risk === "read")
		return { label: "Allowed", detail: "Allowed by an active key" };
	return active.some((key) => key.scope === "propose")
		? { label: "Allowed", detail: "Proposals allowed by an active key" }
		: { label: "Blocked", detail: "Active keys are read only" };
}

const lastUse = (value: string | null) => {
	if (!value) return "Never";
	const time = Date.parse(value);
	return Number.isFinite(time) ? new Date(time).toLocaleString() : "Unknown";
};

/** Active, non-secret MCP key metadata for the administrator's MCP page. */
export function McpActiveKeys({
	keys,
	loading = false,
	failed = false,
	now,
}: {
	keys: AgentKeySummary[];
	loading?: boolean;
	failed?: boolean;
	now?: number;
}) {
	const active = activeAgentKeys(keys, now);
	return (
		<section className="hub-card space-y-3" data-mcp-active-keys>
			<header className="flex items-center justify-between gap-2">
				<h3 className="hub-heading">Active MCP clients</h3>
				<span className="hub-caption">
					{loading
						? "Loading…"
						: `${active.length} ${active.length === 1 ? "key" : "keys"}`}
				</span>
			</header>
			{failed && <p className="hub-caption">Could not load active MCP keys.</p>}
			{!loading && !failed && !active.length && (
				<p className="hub-caption">No active MCP keys.</p>
			)}
			{!failed && active.length > 0 && (
				<ul className="divide-y divide-border">
					{active.map((key) => (
						<li key={key.id} className="py-3 first:pt-0 last:pb-0">
							<div className="flex flex-wrap items-center gap-2">
								<strong className="break-words">{key.name}</strong>
								<span
									className={
										key.scope === "propose" ? "hub-status warn" : "hub-status"
									}
								>
									{key.scope === "propose" ? "Read + propose" : "Read only"}
								</span>
							</div>
							<p className="hub-caption">
								Last used {lastUse(key.lastRequest)}
							</p>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
