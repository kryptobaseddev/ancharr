import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
	type SetupProgress,
	type SetupStepId,
	setupSteps,
} from "#/lib/ai/onboarding";
import { type AISettings, modelSetupState } from "#/lib/ai/settings";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import { sessionRequest } from "#/lib/owner-request";
import type { Job } from "./action-journal";
import type { GettingStartedPage } from "./getting-started";
import {
	ProviderSettings,
	providerNames,
	settingsPath,
} from "./provider-settings";
import { routinesQueryKey } from "./routines";
import { Button } from "./ui/button";

const setupPath = "/api/ai/settings?setup";

type Props = {
	userId: string;
	saving: boolean;
	onFinish: () => void;
	onNavigate: (page: GettingStartedPage) => void;
	onUnauthorized: () => void;
};

/** A provider is contacted only on an explicit check or proposal request. */
export default function AIOnboarding({
	userId,
	saving,
	onFinish,
	onNavigate,
	onUnauthorized,
}: Props) {
	const cache = useQueryClient();
	const [settings, setSettings] = useState<AISettings>();
	const [progress, setProgress] = useState<SetupProgress>();
	const [editing, setEditing] = useState(false);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");

	const refresh = useCallback(async (signal?: AbortSignal) => {
		const [config, state] = await Promise.all([
			sessionRequest<AISettings>(settingsPath, undefined, signal),
			sessionRequest<SetupProgress>(setupPath, undefined, signal),
		]);
		if (!signal?.aborted) {
			setSettings(config);
			setProgress(state);
		}
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void refresh(controller.signal).catch((reason) => {
			if (controller.signal.aborted) return;
			if (reason instanceof Response && reason.status === 401)
				return onUnauthorized();
			setError("Could not load your saved setup. Refresh to try again.");
		});
		return () => controller.abort();
	}, [refresh, onUnauthorized]);

	async function run(message: string, action: () => Promise<void>) {
		if (busy || saving) return;
		setBusy(message);
		setError("");
		try {
			await action();
		} catch (reason) {
			if (reason instanceof Response && reason.status === 401)
				return onUnauthorized();
			const body =
				reason instanceof Response
					? await reason.json().catch(() => null)
					: null;
			setError(
				typeof body?.error === "string"
					? body.error
					: "Could not confirm the result. Refresh setup before trying again.",
			);
		} finally {
			setBusy("");
		}
	}

	async function check() {
		if (!settings) return;
		setSettings({ ...settings, checked: false });
		const result = await sessionRequest<{ ok: boolean; error?: string }>(
			"/api/ai/settings?check",
			{},
		);
		if (!result.ok) return setError(result.error || "Connection check failed.");
		await refresh();
	}

	async function prepare(step: SetupStepId) {
		setProgress(await sessionRequest<SetupProgress>(setupPath, { step }));
	}

	async function approve(job: Job) {
		// Re-read after approval. A lost response must never leave a retryable old plan.
		setProgress(undefined);
		await sessionRequest("/api/actions", {
			approve: job.id,
			planHash: job.planHash,
		});
		await Promise.all([
			refresh(),
			cache.invalidateQueries({
				queryKey:
					job.action === "kb_record_fact"
						? workspaceSnapshotQuery(userId).queryKey
						: routinesQueryKey(userId),
				exact: true,
			}),
		]);
	}

	const state = settings && modelSetupState(settings);
	const showForm =
		editing ||
		state === "unchosen" ||
		state === "needs-key" ||
		state === "needs-consent";
	const blocked = saving || !!busy;
	return (
		<div className="space-y-4 wrap-anywhere" aria-busy={blocked}>
			{error && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{error}
				</p>
			)}
			{busy && <output className="block text-sm">{busy}</output>}
			{!settings && !error && <output>Loading provider settings…</output>}
			{settings && showForm && (
				<>
					<h2 className="hub-heading">Choose your AI provider</h2>
					<p className="hub-caption">
						Save a local model or a cloud provider. You’ll check the connection
						separately.
					</p>
					{state === "needs-key" && (
						<p role="alert">
							Add a key for {providerNames[settings.provider]} or choose a
							different provider.
						</p>
					)}
					{state === "needs-consent" && (
						<p role="alert">
							Allow context sharing or choose a local model to continue.
						</p>
					)}
					<ProviderSettings
						settings={settings}
						onUnauthorized={onUnauthorized}
						onSave={(next) => {
							setSettings(next);
							setError("");
							setEditing(false);
						}}
					/>
					{editing && (
						<Button
							variant="ghost"
							className="h-11"
							onClick={() => setEditing(false)}
						>
							Cancel editing
						</Button>
					)}
				</>
			)}
			{settings && !showForm && (
				<>
					<div className="space-y-2">
						<h2 className="hub-heading">
							{providerNames[settings.provider]} · {settings.model}
						</h2>
						{settings.checked ? (
							<output className="flex items-center gap-2 text-sm">
								<CheckCircle2
									aria-hidden
									className="size-5 shrink-0 text-primary"
								/>
								Connection check passed for this model and the read-only hub
								briefing.
							</output>
						) : (
							<p className="hub-caption">
								Send a short test message to this model, then read the hub
								briefing locally. The briefing stays on the hub.
							</p>
						)}
						<div className="flex flex-wrap gap-2">
							<Button
								disabled={blocked}
								variant={settings.checked ? "outline" : "default"}
								className="h-11"
								onClick={() => void run("Checking connection…", check)}
							>
								{settings.checked ? "Check again" : "Check connection"}
							</Button>
							<Button
								disabled={blocked}
								className="h-11"
								variant="outline"
								onClick={() => {
									setEditing(true);
									setError("");
								}}
							>
								Change provider
							</Button>
						</div>
					</div>
					{settings.checked && progress && (
						<SetupChecklist
							progress={progress}
							disabled={blocked}
							onNavigate={onNavigate}
							onFinish={onFinish}
							onPrepare={(step) =>
								void run("Preparing proposal…", () => prepare(step))
							}
							onApprove={(job) =>
								void run("Applying your approval…", () => approve(job))
							}
						/>
					)}
				</>
			)}
			{(error || (settings?.checked && !showForm)) && !editing && (
				<Button
					disabled={blocked}
					variant="ghost"
					className="h-11"
					onClick={() => void run("Refreshing setup…", refresh)}
				>
					Refresh setup
				</Button>
			)}
		</div>
	);
}

const inputLabels: Record<string, string> = {
	title: "Title",
	slug: "Entry identifier",
	category: "Category",
	confidence: "Confidence",
	summary: "Summary",
	content: "Runbook",
	routines: "Routines to run",
};

function ProposalInputs({ input }: { input: unknown }) {
	if (!input || typeof input !== "object")
		return <code>{JSON.stringify(input)}</code>;
	return (
		<dl className="space-y-3 rounded-lg bg-muted p-3">
			{Object.entries(input).map(([key, value]) => (
				<div key={key}>
					<dt className="font-semibold">{inputLabels[key] ?? key}</dt>
					<dd className="mt-1 whitespace-pre-wrap">
						{key === "routines" &&
						Array.isArray(value) &&
						value.every((item) => typeof item === "string") ? (
							<ul className="list-disc pl-5">
								{value.map((item) => (
									<li key={item}>{item}</li>
								))}
							</ul>
						) : typeof value === "string" ? (
							value
						) : (
							JSON.stringify(value)
						)}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** Only the current server proposal can be approved. Model guidance is plain text. */
export function SetupChecklist({
	progress,
	disabled,
	onNavigate,
	onPrepare,
	onApprove,
	onFinish,
}: Pick<Props, "onNavigate" | "onFinish"> & {
	progress: SetupProgress;
	disabled: boolean;
	onPrepare: (step: SetupStepId) => void;
	onApprove: (job: Job) => void;
}) {
	const { steps, guidance } = progress;
	const step = steps.find((entry) => entry.job?.status !== "succeeded");
	const job = step?.job;
	const pending =
		job?.status === "pending" && Date.parse(job.expiresAt) > Date.now();
	const uncertain = job?.status === "running" || job?.status === "unverified";
	return (
		<div className="space-y-4 border-t pt-4">
			<ol className="space-y-2 text-sm">
				{steps.map((item, i) => (
					<li
						key={item.id}
						aria-current={step === item ? "step" : undefined}
						className="flex items-center gap-2 aria-[current=step]:font-semibold"
					>
						{item.job?.status === "succeeded" ? (
							<CheckCircle2
								aria-label="Complete"
								className="size-5 shrink-0 text-primary"
							/>
						) : (
							<span className="w-5 text-center">{i + 1}</span>
						)}
						{item.title}
					</li>
				))}
			</ol>
			{step ? (
				<section className="space-y-3 rounded-xl border bg-background p-4 text-sm">
					<h2 className="hub-heading" aria-live="polite">
						{step.title}
					</h2>
					<p>{step.description}</p>
					{step.id === "connections" && (
						<Button
							variant="outline"
							className="h-11"
							onClick={() => onNavigate("connections")}
						>
							Open connections
						</Button>
					)}
					{step.id === "network" && (
						<Button
							variant="outline"
							className="h-11"
							onClick={() => onNavigate("network")}
						>
							Review network
						</Button>
					)}
					{pending && job ? (
						<>
							{guidance && (
								<div className="space-y-1">
									<strong>Assistant guidance</strong>
									<p>{guidance}</p>
								</div>
							)}
							<strong className="block">Proposed action · {job.action}</strong>
							<ProposalInputs input={job.input} />
							<p className="hub-caption">
								Review the inputs above. This proposal expires at{" "}
								{new Date(job.expiresAt).toLocaleTimeString()}.
							</p>
							<Button
								className="h-11"
								disabled={disabled}
								onClick={() => onApprove(job)}
							>
								Approve and apply
							</Button>
						</>
					) : uncertain ? (
						<output className="block">
							This step is {job.status}. Check the action journal in Hub AI,
							then refresh setup.
						</output>
					) : (
						<>
							{job && (
								<output className="block">
									Previous proposal ·{" "}
									{job.status === "pending" ? "expired" : job.status}
								</output>
							)}
							<p className="hub-caption">
								The model receives a step description and counts. You’ll review
								the proposal before anything changes.
							</p>
							<Button
								className="h-11"
								disabled={disabled}
								onClick={() => onPrepare(step.id)}
							>
								{job ? "Prepare a new proposal" : "Prepare proposal"}
							</Button>
						</>
					)}
				</section>
			) : (
				steps.length === setupSteps.length && (
					<div className="space-y-3">
						<output className="block">
							All five steps ran. Review findings in Briefing, including any
							missing readings.
						</output>
						<Button className="h-11" disabled={disabled} onClick={onFinish}>
							Finish setup
						</Button>
					</div>
				)
			)}
		</div>
	);
}
