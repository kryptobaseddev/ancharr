import { useState } from "react";
import { Button } from "./ui/button";

/** Shown in place of every view built on knowledge, so an unread knowledge base never looks empty. */
export function KnowledgeProblem({
	reason,
	canRetry,
	onReload,
	onUnauthorized,
}: {
	reason: string;
	canRetry: boolean;
	onReload: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");

	async function retry() {
		setBusy(true);
		setNotice("");
		try {
			const response = await fetch("/api/kb", {
				method: "POST",
				credentials: "same-origin",
				redirect: "error",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "retry" }),
			});
			if (response.status === 401) return onUnauthorized();
			// The reason may have changed, so read the state again either way.
			await onReload();
			if (!response.ok) setNotice("Still not available.");
		} catch {
			setNotice(
				"Could not reach Ancharr. Check your connection, then try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="hub-card max-w-2xl space-y-4" role="alert">
			<h2 className="hub-heading">Knowledge is not available</h2>
			<p className="text-(--ancharr-secondary)">{reason}</p>
			<p className="hub-caption">
				Connections, routines and settings still work.
			</p>
			{canRetry ? (
				<Button className="h-11" disabled={busy} onClick={() => void retry()}>
					{busy ? "Trying again…" : "Try again"}
				</Button>
			) : (
				<p className="hub-caption">Ask an administrator to try again.</p>
			)}
			{notice && <p className="hub-caption">{notice}</p>}
		</section>
	);
}
