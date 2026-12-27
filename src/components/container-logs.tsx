import { RefreshCw, ShieldAlert, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DOCKER_LOG_DEFAULT_LINES,
	DOCKER_LOG_MAX_LINES,
	type DockerContainerLogsResponse,
	dockerLogsPath,
	type SelectedContainerLogsContext,
} from "#/lib/adapters/docker-logs";
import { sessionRequest } from "#/lib/owner-request";
import type { ContainerLogTarget } from "./container-inventory-model";
import { Button } from "./ui/button";

const TAIL_CHOICES = [10, 25, 50, 100, 200] as const;

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KiB`;
}

/** Pure read-only untrusted log display; always renders plain text inside pre/code. */
export function ContainerLogsView({
	logs,
	onAskAboutLogs,
}: {
	logs: DockerContainerLogsResponse;
	onAskAboutLogs?: (selection: SelectedContainerLogsContext) => void;
}) {
	const output = useRef<HTMLElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: new lines come last, so every reading opens at its end
	useEffect(() => {
		if (output.current) output.current.scrollTop = output.current.scrollHeight;
	}, [logs]);
	return (
		<div className="space-y-3" data-container-logs-view>
			<div
				role="note"
				data-container-logs-untrusted
				className="flex items-start gap-2 rounded-md border border-(--ancharr-warning)/40 bg-(--ancharr-warning)/10 p-3 text-sm"
			>
				<ShieldAlert
					aria-hidden
					className="mt-0.5 size-4 shrink-0 text-(--ancharr-warning)"
				/>
				<div className="min-w-0 space-y-1">
					<p className="font-medium">Written by the app in this container</p>
					<p className="hub-caption">
						Ancharr has not checked what it says. Passwords and keys it
						recognizes are hidden, but others may still show. The assistant sees
						these lines only if you choose to ask about them.
					</p>
				</div>
			</div>
			<p className="hub-caption" data-container-logs-meta>
				{logs.providerName} · {logs.containerId} · {logs.lineCount}{" "}
				{logs.lineCount === 1 ? "line" : "lines"} ·{" "}
				{formatBytes(logs.byteCount)}
				{logs.redactedCount > 0 &&
					` · ${logs.redactedCount} ${logs.redactedCount === 1 ? "secret" : "secrets"} hidden`}
				{logs.truncated &&
					!logs.truncatedBy.includes("wire") &&
					" · Older lines are left out"}
				{logs.truncatedBy.includes("wire") &&
					" · This container writes a lot, so the newest lines are missing. Choose fewer lines to see them."}
			</p>
			<section
				ref={output}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard must be able to scroll it
				tabIndex={0}
				aria-label={`Log lines of ${logs.containerName}`}
				data-container-logs-output
				className="max-h-96 overflow-auto rounded-md border bg-background p-3"
			>
				<pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
					<code>
						{logs.lines.length > 0
							? logs.lines.join("\n")
							: "This container has not written anything."}
					</code>
				</pre>
			</section>
			{onAskAboutLogs && (
				<Button
					type="button"
					variant="outline"
					className="min-h-11 w-full gap-2"
					data-container-logs-ask
					onClick={() =>
						onAskAboutLogs({
							providerId: logs.providerId,
							providerName: logs.providerName,
							containerId: logs.containerId,
							containerName: logs.containerName,
							tail: logs.limits.maxLines,
						})
					}
				>
					<Sparkles aria-hidden className="size-4" />
					Ask the assistant about these lines
				</Button>
			)}
		</div>
	);
}

/** Admin-only, read-only bounded log viewer for one explicitly selected Docker container. */
export function ContainerLogsPanel({
	target,
	onAskAboutLogs,
	onUnauthorized,
}: {
	target: ContainerLogTarget;
	onAskAboutLogs?: (selection: SelectedContainerLogsContext) => void;
	onUnauthorized: () => void;
}) {
	const [tail, setTail] = useState<number>(DOCKER_LOG_DEFAULT_LINES);
	const [logs, setLogs] = useState<DockerContainerLogsResponse>();
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState("");
	const [reloadSeq, setReloadSeq] = useState(0);

	const load = useCallback(
		async (signal: AbortSignal, _seq: number) => {
			setBusy(true);
			setError("");
			try {
				const boundedTail = Math.min(tail, DOCKER_LOG_MAX_LINES);
				const data = await sessionRequest<DockerContainerLogsResponse>(
					dockerLogsPath(target.providerId, target.containerId, boundedTail),
					undefined,
					signal,
				);
				setLogs(data);
			} catch (err) {
				if (signal.aborted) return;
				if (err instanceof Response) {
					if (err.status === 401) {
						onUnauthorized();
						return;
					}
					const body = (await err.json().catch(() => null)) as {
						error?: unknown;
					} | null;
					setError(
						typeof body?.error === "string"
							? body.error
							: "Could not read container logs.",
					);
				} else {
					setError("Could not read container logs.");
				}
			} finally {
				if (!signal.aborted) setBusy(false);
			}
		},
		[target.providerId, target.containerId, tail, onUnauthorized],
	);

	useEffect(() => {
		const controller = new AbortController();
		void load(controller.signal, reloadSeq);
		return () => controller.abort();
	}, [load, reloadSeq]);

	return (
		<div className="mt-4 space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<fieldset className="flex flex-wrap items-center gap-1">
					<legend className="sr-only">Line limit</legend>
					{TAIL_CHOICES.map((count) => (
						<button
							key={count}
							type="button"
							aria-pressed={tail === count}
							className="min-h-11 rounded-md border px-3 text-sm aria-pressed:border-primary aria-pressed:text-primary"
							onClick={() => setTail(count)}
						>
							Last {count} lines
						</button>
					))}
				</fieldset>
				<Button
					type="button"
					variant="outline"
					className="min-h-11 gap-2"
					disabled={busy}
					onClick={() => setReloadSeq((n) => n + 1)}
				>
					<RefreshCw
						aria-hidden
						className={busy ? "size-4 animate-spin" : "size-4"}
					/>
					Refresh
				</Button>
			</div>
			{busy && !logs && (
				<p className="hub-caption" aria-live="polite" aria-busy="true">
					Reading the logs of {target.containerName}…
				</p>
			)}
			{error && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{error}
				</p>
			)}
			{logs && (
				<ContainerLogsView logs={logs} onAskAboutLogs={onAskAboutLogs} />
			)}
		</div>
	);
}
