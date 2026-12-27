import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type {
	CuratorItem,
	CuratorQuestion,
	CuratorSummary as Summary,
} from "#/lib/curator/types";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { relativeTime } from "./briefing";
import { routinesQueryRoot } from "./routines";
import { Button } from "./ui/button";

function Items({ title, items }: { title: string; items: CuratorItem[] }) {
	if (!items.length) return null;
	return (
		<div>
			<h4 className="finding-title">{title}</h4>
			<ul className="space-y-1">
				{items.map((item) => (
					<li key={`${item.at}:${item.text}`} className="hub-caption">
						{item.text}
						{item.reported.length > 0 &&
							` It calls itself ${item.reported.map(({ text }) => `"${text}"`).join(", ")}.`}{" "}
						<span className="whitespace-nowrap">{relativeTime(item.at)}</span>
					</li>
				))}
			</ul>
		</div>
	);
}

function Question({
	question,
	busy,
	onAnswer,
}: {
	question: CuratorQuestion;
	busy: boolean;
	onAnswer?: (choice: "apply" | "keep") => void;
}) {
	return (
		<li className="finding finding-warning">
			<span className="finding-dot" aria-hidden />
			<div className="min-w-0 flex-1">
				<p className="finding-title">{question.title}</p>
				<p className="hub-caption">{question.why}</p>
				<ul className="hub-caption mt-1 [overflow-wrap:anywhere]">
					{question.lines.map((line) => (
						<li key={line}>{line}</li>
					))}
				</ul>
			</div>
			{onAnswer && (
				<div className="finding-actions">
					{question.choices.map(({ id, label }) => (
						<Button
							key={id}
							variant={id === "apply" ? "outline" : "ghost"}
							size="sm"
							className="h-11"
							aria-label={`${label}: ${question.title}`}
							aria-busy={busy || undefined}
							onClick={() => !busy && onAnswer(id)}
						>
							{label}
						</Button>
					))}
				</div>
			)}
		</li>
	);
}

/**
 * What changed on the network, what Ancharr did about it and what needs the owner. Short on
 * purpose: it is read in half a minute, inside the briefing.
 */
export function CuratorSummary({
	summary,
	canManage,
}: {
	summary: Summary;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [undoing, setUndoing] = useState<string | null>(null);
	const online = useOnlineStatus();
	const writesDisabled = busy || !online;
	async function send(command: Record<string, unknown>, done: string) {
		if (!online) return;
		setBusy(true);
		setNotice("");
		try {
			const { text } = await sessionRequest<{ text?: string }>(
				"/api/routines",
				command,
			);
			// An undo can keep records, and the server says which and why.
			setNotice(text ?? done);
		} catch (error) {
			const body =
				error instanceof Response
					? ((await error.json().catch(() => null)) as {
							error?: string;
						} | null)
					: null;
			setNotice(body?.error ?? "That didn't work. Try again.");
		} finally {
			setUndoing(null);
			setBusy(false);
			// A refusal can mean the question changed, so the list is read again either way.
			await queryClient.invalidateQueries({ queryKey: routinesQueryRoot });
		}
	}
	const { changed, did, needsYou, explanation, undo } = summary;
	const news = changed.length + did.length > 0;
	return (
		<section className="space-y-3 px-1" aria-labelledby="curator-title">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="min-w-0">
					<h3 id="curator-title" className="finding-title">
						Your network: {summary.headline}
					</h3>
					<p className="hub-caption">
						{summary.note ?? `Last look ${relativeTime(summary.lastLookAt)}`}
					</p>
				</div>
				{canManage && news && (
					<Button
						variant="ghost"
						size="sm"
						className="h-11"
						aria-label="Got it: clear these network changes"
						disabled={writesDisabled}
						aria-busy={busy || undefined}
						onClick={() =>
							!writesDisabled &&
							void send({ action: "curator-seen" }, "Cleared.")
						}
					>
						Got it
					</Button>
				)}
			</div>
			{notice && (
				<output className="block text-sm text-(--ancharr-secondary)">
					{notice}
				</output>
			)}
			{needsYou.length > 0 && (
				<ul className="briefing-findings" aria-label="Questions for you">
					{needsYou.map((question) => (
						<Question
							key={question.key}
							question={question}
							busy={writesDisabled}
							onAnswer={
								canManage
									? (choice) =>
											void send(
												{
													action: "curator-answer",
													key: question.key,
													choice,
													hash: question.hash,
												},
												choice === "apply" ? "Changed." : "Left as it is.",
											)
									: undefined
							}
						/>
					))}
				</ul>
			)}
			{summary.moreQuestions > 0 && (
				<p className="hub-caption">{summary.moreQuestions} more after these.</p>
			)}
			{explanation && (
				<p className="hub-caption">
					{explanation.text} <em>Written by your AI model, not checked.</em>
				</p>
			)}
			<Items title="What changed" items={changed} />
			<Items title="What was recorded" items={did} />
			{summary.more > 0 && (
				<p className="hub-caption">{summary.more} older changes not shown.</p>
			)}
			{canManage && undo.length > 0 && (
				<ul className="space-y-1" aria-label="Undo">
					{undo.map(({ runId, at, changes }) => {
						const what = `${changes} ${changes === 1 ? "change" : "changes"} recorded ${relativeTime(at)}`;
						return (
							<li
								key={runId}
								className="hub-caption flex flex-wrap items-center gap-2"
							>
								<span className="min-w-0 flex-1">
									{undoing === runId
										? `Undo ${what}? Ancharr will not record them again.`
										: what}
								</span>
								{undoing === runId && (
									<Button
										variant="ghost"
										size="sm"
										className="h-11"
										onClick={() => setUndoing(null)}
									>
										Keep
									</Button>
								)}
								<Button
									variant={undoing === runId ? "outline" : "ghost"}
									size="sm"
									className="h-11"
									aria-label={`Undo ${what}`}
									aria-busy={busy || undefined}
									onClick={() => {
										if (busy) return;
										if (undoing !== runId) setUndoing(runId);
										else
											void send({ action: "curator-undo", runId }, "Undone.");
									}}
								>
									Undo
								</Button>
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}
