import { type ReactElement, useState } from "react";
import {
	assistantChangeNames,
	planName,
} from "#/lib/actions/assistant-changes";
import type { Job } from "./action-journal";
import { Button } from "./ui/button";

const shown = 10;

/** What the assistant proposed and an administrator applied, each with its undo. */
export function AssistantChanges({
	jobs,
	busy,
	onUndo,
}: {
	jobs: Job[];
	busy: boolean;
	/** Rejects with the response when the hub refuses. */
	onUndo: (job: Job) => Promise<void>;
}): ReactElement | null {
	const [problem, setProblem] = useState("");
	const changes = jobs.filter((job) => job.canUndo).slice(0, shown);
	if (!changes.length && !problem) return null;

	async function undo(job: Job) {
		setProblem("");
		try {
			await onUndo(job);
		} catch (error) {
			const body: unknown =
				error instanceof Response
					? await error.json().catch(() => null)
					: undefined;
			const reason = (body as { error?: unknown } | null | undefined)?.error;
			setProblem(
				typeof reason === "string"
					? reason
					: "Could not confirm the undo. Refresh to see the current state.",
			);
		}
	}

	return (
		<details className="hub-card">
			<summary className="min-h-11 cursor-pointer">
				Changes by the assistant · {changes.length}
			</summary>
			{problem && (
				<p role="alert" className="mt-2 text-sm text-[var(--ancharr-warning)]">
					{problem}
				</p>
			)}
			<ul className="mt-3 divide-y text-sm">
				{changes.map((job) => (
					<li
						key={job.id}
						className="flex flex-wrap items-center justify-between gap-3 py-3"
					>
						<span className="min-w-0 wrap-anywhere">
							{assistantChangeNames[job.action] ?? planName(job.action)} ·{" "}
							{job.target}
							<span className="block text-muted-foreground">
								{new Date(job.createdAt).toLocaleString()}
							</span>
						</span>
						<Button
							type="button"
							variant="outline"
							className="min-h-11"
							aria-label={`Undo: ${assistantChangeNames[job.action] ?? planName(job.action)}, ${job.target}`}
							disabled={busy}
							onClick={() => void undo(job)}
						>
							Undo
						</Button>
					</li>
				))}
			</ul>
		</details>
	);
}
