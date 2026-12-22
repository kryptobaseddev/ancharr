import type { ReactElement } from "react";

export type JobStep = { name: string; status: string };
export type Job = {
	id: string;
	target: string;
	action: string;
	actor: string;
	input: unknown;
	planHash: string;
	status: string;
	createdAt: string;
	expiresAt: string;
	steps?: JobStep[];
};
export type CatalogAction = {
	name: string;
	risk: "read" | "write";
	uiOnly: boolean;
};
export type Catalog = { actions: CatalogAction[]; jobs: Job[] };

/** Tools an AI model or MCP key may use; admin-only UI flows are excluded. */
export function agentTools(catalog: Catalog): CatalogAction[] {
	return catalog.actions.filter((action) => action.uiOnly === false);
}

/**
 * Pending agent proposals Hub AI may approve generically. UI-origin jobs, admin-only flows and
 * actions missing from the catalog keep their own reviewed flow.
 */
export function approvableJobs(catalog: Catalog): Job[] {
	const allowed = new Set(
		agentTools(catalog)
			.filter((action) => action.risk === "write")
			.map((action) => action.name),
	);
	return catalog.jobs.filter(
		(job) =>
			job.status === "pending" &&
			agentOrigins.has(job.actor) &&
			allowed.has(job.action),
	);
}

const origins: Record<string, string> = {
	ui: "Ancharr screen",
	"hub-ai": "Hub AI",
	mcp: "MCP agent",
};
const agentOrigins = new Set(["mcp", "hub-ai"]);

/** Collapsed, read-only list of recent jobs; never forwarded to a model or MCP. */
export function ActionJournal({ jobs }: { jobs: Job[] }): ReactElement {
	const recent = jobs.slice(0, 20);
	return (
		<details className="hub-card">
			<summary className="min-h-11 cursor-pointer">
				Action journal · {recent.length} recent
			</summary>
			<p className="mt-2 text-sm text-muted-foreground">
				Read only. To review a change, re-open the flow that started it (Add
				device, Add service, media requests, private route or Tailscale) instead
				of retrying. When an outcome is unknown, check the device or service
				yourself before another attempt.
			</p>
			{recent.length ? (
				<ul className="mt-3 divide-y text-sm">
					{recent.map((job) => (
						<li key={job.id} className="space-y-1 py-3">
							<p>
								{job.action} · {job.target}
							</p>
							<p className="text-muted-foreground">
								#{job.id.slice(0, 8)} · {job.status} ·{" "}
								{origins[job.actor] ?? "Other"} ·{" "}
								{new Date(job.createdAt).toLocaleString()}
							</p>
							{job.steps?.length ? (
								<p className="text-muted-foreground">
									Steps:{" "}
									{job.steps
										.map((step) => `${step.name} ${step.status}`)
										.join(", ")}
								</p>
							) : null}
							{job.status === "running" && (
								<p className="text-[var(--ancharr-warning)]">
									In progress or interrupted. Check before retrying.
								</p>
							)}
							{job.status === "unverified" && (
								<p className="text-[var(--ancharr-warning)]">
									Outcome unknown. Ancharr will not retry it. Check the result
									manually, then re-open the original flow to review.
								</p>
							)}
						</li>
					))}
				</ul>
			) : (
				<p className="mt-3 text-sm text-muted-foreground">
					No actions recorded yet.
				</p>
			)}
		</details>
	);
}
