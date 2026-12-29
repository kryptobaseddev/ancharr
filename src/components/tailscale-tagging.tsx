import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Lock, Network } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Provider } from "#/lib/adapters/providers";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import type { HubHost } from "./hub-data";
import { focusStep } from "./hub-dialog";
import { Details, type Fields } from "./hub-panels";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { FieldError, StepBar } from "./onboarding-parts";
import {
	tagNasHostEligible,
	tailscaleNodeChoices,
	tailscaleTagProviders,
} from "./tailscale-tagging-plan";
import {
	parseTagNasApprovalResponse,
	parseTagNasJobResponse,
	parseTagNasPreviewResponse,
	parseTailscaleTaggingCapability,
	type TagNasInput,
	type TagNasJob,
	type TagNasPhase,
	type TagNasPreview,
	tagNasApprovalCommand,
	tagNasErrorMessage,
	tagNasFormSchema,
	tagNasPendingMatches,
	tagNasPreviewCommand,
	tagNasPreviewMatches,
	tagNasProposalCommand,
	tagNasSelectionSchema,
	tagNasSucceeded,
} from "./tailscale-tagging-validation";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const steps: [string, string][] = [
	["configure", "Select"],
	["preview", "Preview"],
	["plan", "Approve"],
];
type Stage = "configure" | "preview" | "plan" | "done";

export const tailscaleTaggingCapabilityQueryKey = (userId?: string) =>
	["tailscale-tagging-capability", userId ?? "signed-out"] as const;

function hostFields(host: HubHost): Fields {
	return [
		["Device", host.name],
		["Inventory ID", host.id],
		["Address", host.ip],
		["Role", host.role],
		["Inventory status", host.status ?? "Recorded"],
	];
}

function previewNodeFields(preview: TagNasPreview): Fields {
	const { node } = preview;
	return [
		["Node name", node.name || "No name returned"],
		["Stable node ID", node.nodeId],
		["Hostname", node.hostname],
		["Addresses", node.addresses.join(", ")],
		["System", node.os],
		["Current user identity", node.user || "None returned"],
		[
			"Current tags",
			node.tags?.length ? node.tags.join(", ") : "Untagged · no tags returned",
		],
		["Authorized", node.authorized ? "Yes" : "No"],
		["Shared-in node", node.isExternal ? "Yes" : "No"],
		["Key expiry disabled", node.keyExpiryDisabled ? "Yes" : "No"],
		["Key expires", node.expires ?? "None returned"],
		["Last seen", node.lastSeen ?? "None returned"],
	];
}

function TagEffects({ effects }: { effects: string[] }) {
	return (
		<section aria-labelledby="tag-nas-effects" className="space-y-2">
			<h4 id="tag-nas-effects" className="font-medium">
				Identity and access impact
			</h4>
			<ul className="list-disc space-y-1 pl-5 text-sm">
				{effects.map((effect) => (
					<li key={effect}>{effect}</li>
				))}
			</ul>
			<p className="text-sm text-(--ancharr-warning)">
				Restoring the previous user requires manual re-authentication by that
				user. Ancharr cannot restore the user identity automatically.
			</p>
		</section>
	);
}

/** Exact pending plan review before the one separate provider-write approval. */
export function TailscaleTagPlanReview({
	preview,
	job,
	busy,
	onApprove,
	onBack,
}: {
	preview: TagNasPreview;
	job: TagNasJob;
	busy: boolean;
	onApprove: () => void;
	onBack: () => void;
}) {
	return (
		<>
			<section id="tag-nas-plan" aria-labelledby="tag-nas-plan-heading">
				<h4 id="tag-nas-plan-heading" className="font-medium">
					Exact tag:nas plan · Approval required
				</h4>
				<Details
					fields={[
						["Host", `${preview.host.name} · ${preview.host.id}`],
						["Node", preview.node.name],
						["Stable node ID", preview.node.nodeId],
						["Only requested tag", preview.tag],
						["Job status", job.status],
					]}
				/>
			</section>
			<TagEffects effects={preview.effects} />
			<p className="hub-caption">
				The only requested provider write sets this node&apos;s tags to exactly
				[tag:nas]. No ACL, route, DNS, inventory, or other device setting is
				part of this request. Approval is a separate request after this review.
			</p>
			<details id="tag-nas-technical-details" className="rounded-md border">
				<summary className="flex min-h-11 cursor-pointer items-center px-3 font-medium">
					Technical details
				</summary>
				<div className="px-3 pb-3">
					<Details
						fields={[
							["Job", job.id],
							["Plan hash", job.planHash],
							["Preview revision", preview.revision],
						]}
					/>
				</div>
			</details>
			<Button
				id="tag-nas-confirm"
				type="button"
				disabled={busy}
				className="h-12 w-full"
				onClick={onApprove}
			>
				Approve only tag:nas
			</Button>
			<Button
				type="button"
				variant="ghost"
				disabled={busy}
				className="h-11 w-full"
				onClick={onBack}
			>
				Back without approval
			</Button>
		</>
	);
}

/** The journal receipt only; it never infers DNS, health, monitoring, or access. */
export function TailscaleTagOutcome({
	preview,
	job,
}: {
	preview: TagNasPreview;
	job: TagNasJob;
}) {
	const result = job.result;
	const resultMatchesPreview = result
		? result.providerId === preview.input.providerId &&
			result.hostId === preview.input.hostId &&
			result.nodeId === preview.input.nodeId &&
			result.tag === preview.tag
		: false;
	const succeeded = resultMatchesPreview && tagNasSucceeded(job, preview);
	return (
		<section
			id="tag-nas-receipt"
			aria-labelledby="tag-nas-receipt-heading"
			className="space-y-4"
		>
			<h3
				id="tag-nas-receipt-heading"
				className={`flex items-center gap-2 font-semibold ${succeeded ? "text-primary" : "text-(--ancharr-warning)"}`}
			>
				{succeeded ? (
					<CheckCircle2 aria-hidden className="size-5" />
				) : (
					<AlertCircle aria-hidden className="size-5" />
				)}
				{succeeded
					? `tag:nas confirmed for ${preview.host.name}`
					: "Tag outcome needs review"}
			</h3>
			<Details
				fields={[
					["Host", `${preview.host.name} · ${preview.host.id}`],
					["Node", result?.nodeName ?? preview.node.name],
					["Stable node ID", preview.node.nodeId],
					["Requested tag", "tag:nas"],
					["Previous user identity", result?.previousUser ?? preview.node.user],
					["Job", job.id],
					["Last known job status", job.status],
					["Journal outcome", result?.outcome ?? "No result returned"],
					["Verified at", result?.verifiedAt],
				]}
			/>
			{result ? (
				<section aria-labelledby="tag-nas-guidance">
					<h4 id="tag-nas-guidance" className="font-medium">
						Server guidance
					</h4>
					<p className="hub-caption whitespace-pre-wrap">{result.guidance}</p>
				</section>
			) : (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					The receipt has no result or manual guidance. Treat the outcome as
					unknown and check the action journal.
				</p>
			)}
			{job.steps.length > 0 && (
				<section aria-labelledby="tag-nas-steps">
					<h4 id="tag-nas-steps" className="font-medium">
						Journal steps
					</h4>
					<ul className="divide-y text-sm">
						{job.steps.map((step, index) => (
							// Journal steps are append-only and ordered; the index is their identity.
							// biome-ignore lint/suspicious/noArrayIndexKey: journal order is stable
							<li key={index} className="py-2">
								{step.name} · {step.status}
								{step.resourceId && (
									<span className="hub-caption block">{step.resourceId}</span>
								)}
							</li>
						))}
					</ul>
				</section>
			)}
			<p className="hub-caption">
				{succeeded
					? "The server read-back confirmed exactly tag:nas on the selected node. This receipt does not claim DNS, HTTPS, monitoring, inventory health, or user access."
					: "The server did not confirm an exact tag:nas read-back. Check the action journal and Tailscale Machines before another attempt. Ancharr did not retry."}
			</p>
		</section>
	);
}

/** Separate admin-only, server-opt-in tag:nas flow for a recorded NAS host. */
export function TailscaleTagging({
	host,
	userId,
	providers,
	connectionsBusy,
	connectionsFailed,
	sample,
	isAdmin,
	onReloadConnections,
	onManageConnections,
	onOutcome,
	closeLabel = "Close tag receipt",
	onUnauthorized,
	onClose,
}: {
	host: HubHost;
	userId?: string;
	providers: Provider[];
	connectionsBusy: boolean;
	connectionsFailed: boolean;
	sample: boolean;
	isAdmin: boolean;
	onReloadConnections: () => Promise<void>;
	onManageConnections: () => void;
	/** An approved tag: first without an outcome, then the server's receipt or why there is none. */
	onOutcome?: (preview: TagNasPreview, outcome?: TagNasJob | string) => void;
	closeLabel?: string;
	onUnauthorized: () => void;
	onClose: () => void;
}) {
	const [stage, setStage] = useState<Stage>("configure");
	const [preview, setPreview] = useState<TagNasPreview>();
	const [job, setJob] = useState<TagNasJob>();
	const [notice, setNotice] = useState("");
	const [nodesLoadedFor, setNodesLoadedFor] = useState<string>();
	const [loadingNodes, setLoadingNodes] = useState(false);
	const online = useOnlineStatus();
	const heading = useRef<HTMLHeadingElement>(null);
	const stageRef = useRef<Stage>(stage);
	stageRef.current = stage;
	const moved = useRef(false);
	const capabilityQuery = useQuery({
		queryKey: tailscaleTaggingCapabilityQueryKey(userId),
		enabled: Boolean(userId && !sample && isAdmin && online),
		retry: false,
		gcTime: 0,
		staleTime: 0,
		refetchOnWindowFocus: false,
		queryFn: async ({ signal }) => {
			try {
				return parseTailscaleTaggingCapability(
					await sessionRequest<unknown>("/api/actions", undefined, signal),
				);
			} catch (error) {
				if (error instanceof Response && error.status === 401) {
					onUnauthorized();
				}
				throw error;
			}
		},
	});

	function showError(phase: TagNasPhase, error: unknown) {
		if (error instanceof Response && error.status === 401) {
			onUnauthorized();
			return;
		}
		setNotice(tagNasErrorMessage(phase, error));
	}

	const previewMutation = useMutation({
		mutationFn: async (input: TagNasInput) =>
			parseTagNasPreviewResponse(
				await sessionRequest<unknown>(
					"/api/actions",
					tagNasPreviewCommand(input),
				),
			),
		retry: false,
		onSuccess: (result, input) => {
			form.setFieldValue("acknowledgeOwnership", false);
			form.setFieldValue("confirmName", "");
			setJob(undefined);
			if (!tagNasPreviewMatches(result, input)) {
				setPreview(undefined);
				setNotice(
					"The preview did not match the selected host, connection, and node. No plan was built; request a fresh preview.",
				);
				return;
			}
			setPreview(result);
			setNotice("");
			setStage("preview");
		},
		onError: (error) => showError("preview", error),
	});
	const proposeMutation = useMutation({
		mutationFn: async (current: {
			preview: TagNasPreview;
			confirmation: { acknowledgeOwnership: boolean; confirmName: string };
		}) =>
			parseTagNasJobResponse(
				await sessionRequest<unknown>(
					"/api/actions",
					tagNasProposalCommand(current.preview, current.confirmation),
				),
			),
		retry: false,
		onSuccess: (result, current) => {
			if (
				!tagNasPendingMatches(result, current.preview, current.confirmation)
			) {
				resetReview();
				setNotice(
					"The server's pending plan did not match this preview. Nothing was approved; check the action journal and request a fresh preview.",
				);
				return;
			}
			setJob(result);
			setNotice("");
			setStage("plan");
		},
		onError: (error) => {
			showError("propose", error);
			setStage("configure");
			setPreview(undefined);
			setJob(undefined);
		},
	});
	const approveMutation = useMutation({
		onMutate: () => {
			if (preview) onOutcome?.(preview);
		},
		mutationFn: async (current: TagNasJob) =>
			parseTagNasApprovalResponse(
				await sessionRequest<unknown>(
					"/api/actions",
					tagNasApprovalCommand(current),
				),
				current,
			),
		retry: false,
		onSuccess: (result) => {
			setJob(result);
			setNotice("");
			setStage("done");
			if (preview) onOutcome?.(preview, result);
		},
		onError: (error) => {
			showError("approve", error);
			if (preview && !(error instanceof Response && error.status === 401))
				onOutcome?.(preview, tagNasErrorMessage("approve", error));
			setStage("done");
		},
	});
	const form = useForm({
		defaultValues: {
			consent: false,
			providerId: "",
			nodeId: "",
			acknowledgeOwnership: false,
			confirmName: "",
		},
		validators: {
			// Selection is checked before the live preview; acknowledgement and typed name only after it.
			onSubmit: ({ value }) => {
				const parsed = (
					stageRef.current === "configure"
						? tagNasSelectionSchema
						: tagNasFormSchema
				).safeParse(value);
				if (parsed.success) return undefined;
				return {
					fields: Object.fromEntries(
						parsed.error.issues.map((issue) => [
							String(issue.path[0]),
							issue.message,
						]),
					),
				};
			},
		},
		onSubmit: ({ value }) => {
			if (!online) return;
			setNotice("");
			try {
				if (stage === "configure") {
					const parsed = tagNasSelectionSchema.parse(value);
					const provider = tailscaleTagProviders(providers).find(
						(item) => item.id === parsed.providerId,
					);
					const listed =
						provider && nodesLoadedFor === provider.id
							? tailscaleNodeChoices(provider)
							: [];
					if (
						!provider ||
						!listed.some((item) => item.id === `node:${parsed.nodeId}`)
					) {
						setNotice(
							"Choose a node from the explicitly loaded saved list. No preview was requested.",
						);
						return;
					}
					previewMutation.mutate({
						providerId: provider.id,
						hostId: host.id,
						nodeId: parsed.nodeId,
					});
					return;
				}
				if (stage === "preview" && preview) {
					const parsed = tagNasFormSchema.parse(value);
					if (!preview.canApply) {
						setNotice(
							"This preview cannot be applied. Request a fresh preview.",
						);
						return;
					}
					if (parsed.confirmName !== preview.confirmName) {
						setNotice(
							`Type ${preview.confirmName} exactly before building the plan.`,
						);
						return;
					}
					proposeMutation.mutate({
						preview,
						confirmation: {
							acknowledgeOwnership: parsed.acknowledgeOwnership,
							confirmName: parsed.confirmName,
						},
					});
				}
			} catch {
				setNotice(
					"Review the consent, saved connection, enrolled node, and ownership acknowledgement.",
				);
			}
		},
	});
	const providerId = useSelector(
		form.store,
		(state) => state.values.providerId,
	);
	const nodeId = useSelector(form.store, (state) => state.values.nodeId);
	const consent = useSelector(form.store, (state) => state.values.consent);
	const tailscaleProviders = tailscaleTagProviders(providers);
	const selectedProvider = tailscaleProviders.find(
		(provider) => provider.id === providerId,
	);
	const nodeChoices =
		selectedProvider && nodesLoadedFor === selectedProvider.id
			? tailscaleNodeChoices(selectedProvider)
			: [];
	const selectedNode = nodeChoices.find((item) => item.id === `node:${nodeId}`);
	const busy =
		previewMutation.isPending ||
		proposeMutation.isPending ||
		approveMutation.isPending ||
		connectionsBusy ||
		loadingNodes;
	const writesDisabled = busy || !online;

	function resetReview() {
		previewMutation.reset();
		proposeMutation.reset();
		approveMutation.reset();
		setStage("configure");
		setPreview(undefined);
		setJob(undefined);
		setNotice("");
		form.setFieldValue("acknowledgeOwnership", false);
		form.setFieldValue("confirmName", "");
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: stage is the trigger; move focus to the new step heading.
	useEffect(() => {
		if (moved.current) focusStep(heading.current);
		moved.current = true;
	}, [stage]);

	const cancel = (
		<Button
			id="tag-nas-cancel"
			type="button"
			variant="ghost"
			className="h-11 w-full"
			onClick={onClose}
		>
			<Network aria-hidden />
			{stage === "done" ? closeLabel : "Cancel Tailscale tagging"}
		</Button>
	);

	if (sample || !isAdmin) {
		return (
			<section className="hub-card mt-5 space-y-3">
				<h3 className="hub-heading">Administrator access required</h3>
				<p className="hub-caption">
					Tailscale tagging is available only in the signed-in private workspace
					for hub administrators. Sample and agent sessions cannot request a
					preview or change.
				</p>
				{cancel}
			</section>
		);
	}
	if (!tagNasHostEligible(host)) {
		return (
			<section className="hub-card mt-5 space-y-3" role="alert">
				<h3 className="hub-heading">A recorded NAS host is required</h3>
				<p className="hub-caption">
					Planned devices and non-NAS inventory records are not eligible. No
					node was contacted.
				</p>
				{cancel}
			</section>
		);
	}
	if (!online) {
		return (
			<section className="hub-card mt-5 space-y-3">
				<OfflineReadOnlyNotice message="Tailscale tag previews and changes are disabled while offline." />
				{cancel}
			</section>
		);
	}
	if (capabilityQuery.isPending) {
		return (
			<div className="mt-5 space-y-3">
				<output className="block hub-caption" aria-busy="true">
					Checking whether the server allows Tailscale tagging…
				</output>
				{cancel}
			</div>
		);
	}
	if (capabilityQuery.isError) {
		return (
			<section className="hub-card mt-5 space-y-3" role="alert">
				<h3 className="hub-heading">Tagging availability is unknown</h3>
				<p className="hub-caption">
					The server could not confirm whether this flow is available. No node
					was contacted and no change was requested.
				</p>
				{cancel}
			</section>
		);
	}
	if (!capabilityQuery.data) {
		return (
			<section className="hub-card mt-5 space-y-3">
				<h3 className="hub-heading">Tailscale tagging is off</h3>
				<p className="hub-caption">
					A server administrator must set ANCHARR_TAILSCALE_TAGGING=true,
					ANCHARR_MASTER_KEY and a separate ANCHARR_TAILSCALE_TAG_TOKEN. It is
					off by default. No node was contacted and no change was requested.
				</p>
				{cancel}
			</section>
		);
	}
	if (connectionsFailed) {
		return (
			<section className="mt-5 space-y-3" role="alert">
				<h3 className="hub-heading">Saved connections unavailable</h3>
				<p className="hub-caption">
					The saved connection list could not be loaded. No node was contacted
					and no preview or change was requested.
				</p>
				{cancel}
			</section>
		);
	}
	if (connectionsBusy && !providers.length) {
		return (
			<div className="mt-5 space-y-3">
				<output className="block hub-caption" aria-busy="true">
					Loading saved connections…
				</output>
				{cancel}
			</div>
		);
	}
	if (!tailscaleProviders.length) {
		return (
			<section className="hub-card mt-5 space-y-3">
				<h3 className="hub-heading">
					A saved Tailscale connection is required
				</h3>
				<p className="hub-caption">
					Pair Tailscale in Connections first. This flow never accepts a tailnet
					URL, API token, or manually entered node ID.
				</p>
				<Button type="button" onClick={onManageConnections}>
					Open Connections
				</Button>
				{cancel}
			</section>
		);
	}

	return (
		<div className="mt-5 space-y-4">
			<OfflineReadOnlyNotice message="Tailscale tag previews and changes are disabled while offline." />
			<StepBar steps={steps} current={stage} />
			<h3
				ref={heading}
				tabIndex={-1}
				className="flex items-center gap-2 rounded-sm font-semibold outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
			>
				<Lock aria-hidden className="size-5 text-primary" />
				{stage === "configure" && "Select an enrolled node"}
				{stage === "preview" && "Review tag:nas identity change"}
				{stage === "plan" && "Review exact tag:nas plan"}
				{stage === "done" && "Tailscale journal receipt"}
			</h3>
			<form
				className="space-y-4"
				aria-busy={busy}
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					if (!writesDisabled) void form.handleSubmit();
				}}
			>
				{stage === "configure" && (
					<fieldset disabled={writesDisabled} className="space-y-4">
						<p className="hub-caption">
							Optional and separate from inventory approval and private route
							setup. Checking consent sends nothing. Loading the node list reads
							saved Ancharr records only; preview is the first live node read.
						</p>
						<section id="tag-nas-host-context" aria-label="Recorded NAS host">
							<Details fields={hostFields(host)} />
						</section>
						<form.Field name="consent">
							{(field) => (
								<div>
									<label className="flex min-h-11 items-start gap-3 text-sm font-medium">
										<input
											id="tag-nas-consent"
											type="checkbox"
											name={field.name}
											className="mt-1 size-4 shrink-0"
											checked={field.state.value}
											onBlur={field.handleBlur}
											aria-describedby="tag-nas-consent-error"
											onChange={(event) => {
												field.handleChange(event.target.checked);
												setNodesLoadedFor(undefined);
												form.setFieldValue("providerId", "");
												form.setFieldValue("nodeId", "");
												form.setFieldValue("acknowledgeOwnership", false);
												resetReview();
											}}
										/>
										I consent to open the optional Tailscale tag:nas flow for
										this recorded NAS.
									</label>
									<FieldError
										id="tag-nas-consent-error"
										errors={field.state.meta.errors}
									/>
								</div>
							)}
						</form.Field>
						{consent && (
							<>
								<form.Field name="providerId">
									{(field) => (
										<div>
											<Label htmlFor="tag-nas-connection">
												Saved Tailscale connection
											</Label>
											<select
												id="tag-nas-connection"
												name={field.name}
												className="h-11 w-full rounded-md border bg-card px-3"
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => {
													field.handleChange(event.target.value);
													setNodesLoadedFor(undefined);
													form.setFieldValue("nodeId", "");
													form.setFieldValue("acknowledgeOwnership", false);
													resetReview();
												}}
												required
												aria-invalid={!field.state.meta.isValid}
												aria-describedby="tag-nas-connection-error"
											>
												<option value="">Choose a saved connection</option>
												{tailscaleProviders.map((provider) => (
													<option key={provider.id} value={provider.id}>
														{provider.name}
													</option>
												))}
											</select>
											<FieldError
												id="tag-nas-connection-error"
												errors={field.state.meta.errors}
											/>
										</div>
									)}
								</form.Field>
								<Button
									id="tag-nas-load-nodes"
									type="button"
									variant="outline"
									className="h-11 w-full"
									disabled={!selectedProvider || busy}
									onClick={() => {
										if (!selectedProvider) return;
										setLoadingNodes(true);
										setNodesLoadedFor(undefined);
										form.setFieldValue("nodeId", "");
										resetReview();
										void onReloadConnections()
											.then(() => {
												setNodesLoadedFor(selectedProvider.id);
												setNotice("");
											})
											.catch(() => {
												setNotice(
													"The saved node list could not be reloaded. No live node was contacted.",
												);
											})
											.finally(() => setLoadingNodes(false));
									}}
								>
									{loadingNodes
										? "Loading saved node list…"
										: "Load saved node list"}
								</Button>
								{selectedProvider && nodesLoadedFor === selectedProvider.id && (
									<p className="hub-caption">
										{selectedProvider.reading?.ok
											? `Saved check from ${new Date(selectedProvider.reading.checkedAt).toLocaleString()}. This is not a new Tailscale fetch.`
											: "No successful saved node list exists. Open Connections and select Check; Ancharr will not do that automatically."}
									</p>
								)}
								{selectedProvider &&
									nodesLoadedFor === selectedProvider.id &&
									selectedProvider.reading?.ok &&
									!nodeChoices.length && (
										<p
											role="alert"
											className="text-sm text-(--ancharr-warning)"
										>
											No enrolled nodes with stable IDs are in this saved check.
											Open Connections and select Check to refresh it
											deliberately.
										</p>
									)}
								{selectedProvider &&
									nodesLoadedFor === selectedProvider.id &&
									(!selectedProvider.reading?.ok || !nodeChoices.length) && (
										<Button
											type="button"
											variant="outline"
											className="h-11 w-full"
											onClick={onManageConnections}
										>
											Open Connections to check nodes
										</Button>
									)}
								<form.Field name="nodeId">
									{(field) => (
										<div>
											<Label htmlFor="tag-nas-node">Enrolled node</Label>
											<select
												id="tag-nas-node"
												name={field.name}
												className="h-11 w-full rounded-md border bg-card px-3"
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => {
													field.handleChange(event.target.value);
													form.setFieldValue("acknowledgeOwnership", false);
													resetReview();
												}}
												disabled={!nodeChoices.length}
												required
												aria-invalid={!field.state.meta.isValid}
												aria-describedby="tag-nas-node-hint tag-nas-node-error"
											>
												<option value="">Choose an enrolled node</option>
												{nodeChoices.map((node) => (
													<option key={node.id} value={node.id.slice(5)}>
														{node.name} · {node.id.slice(5)} · {node.status}
													</option>
												))}
											</select>
											<p id="tag-nas-node-hint" className="hub-caption">
												Preview verifies that this node is enrolled and
												untagged. Existing tags are never replaced. No node is
												selected automatically.
											</p>
											<FieldError
												id="tag-nas-node-error"
												errors={field.state.meta.errors}
											/>
										</div>
									)}
								</form.Field>
								{selectedNode && (
									<section
										id="tag-nas-node-context"
										aria-label="Selected node from saved check"
									>
										<h4 className="font-medium">
											Saved node context · Not live
										</h4>
										<Details
											fields={[
												["Node", selectedNode.name],
												["Stable node ID", selectedNode.id.slice(5)],
												["Saved status", selectedNode.status],
												["Saved details", selectedNode.detail],
												[
													"Last successful check",
													selectedProvider?.reading?.checkedAt,
												],
											]}
										/>
									</section>
								)}
								<Button
									id="tag-nas-preview"
									type="submit"
									className="h-12 w-full"
								>
									{previewMutation.isPending
										? "Requesting live preview…"
										: "Preview tag:nas identity change"}
								</Button>
							</>
						)}
					</fieldset>
				)}

				{stage === "preview" && preview && (
					<div id="tag-nas-plan" className="space-y-4">
						<section
							id="tag-nas-host-context"
							aria-label="Live preview NAS host"
						>
							<Details
								fields={[
									["Device", preview.host.name],
									["Inventory ID", preview.host.id],
									["Address", preview.host.ip],
									["Role", preview.host.role],
								]}
							/>
						</section>
						<section id="tag-nas-node-context" aria-label="Live preview node">
							<h4 className="font-medium">Live server preview · Not applied</h4>
							<Details fields={previewNodeFields(preview)} />
						</section>
						<TagEffects effects={preview.effects} />
						{preview.reason && (
							<p
								role={preview.canApply ? "status" : "alert"}
								className="flex gap-2 text-sm text-(--ancharr-warning)"
							>
								<AlertCircle aria-hidden className="size-5 shrink-0" />
								{preview.reason}
							</p>
						)}
						{preview.canApply ? (
							<fieldset disabled={writesDisabled} className="space-y-3">
								<form.Field name="acknowledgeOwnership">
									{(field) => (
										<div className="rounded-md border p-3">
											<label className="flex min-h-11 items-start gap-3 text-sm font-medium">
												<input
													id="tag-nas-identity-ack"
													type="checkbox"
													name={field.name}
													className="mt-1 size-4 shrink-0"
													checked={field.state.value}
													onBlur={field.handleBlur}
													aria-describedby="tag-nas-identity-error"
													onChange={(event) => {
														field.handleChange(event.target.checked);
														proposeMutation.reset();
														setJob(undefined);
														setNotice("");
													}}
												/>
												I understand that tag:nas replaces the node&apos;s user
												identity, moves access ownership to tag owners, and
												keeps key expiry unchanged until the device
												re-authenticates.
											</label>
											<p className="hub-caption mt-2">
												Restoring the previous user requires manual
												re-authentication by that user.
											</p>
											<FieldError
												id="tag-nas-identity-error"
												errors={field.state.meta.errors}
											/>
										</div>
									)}
								</form.Field>
								<form.Field
									name="confirmName"
									validators={{
										onChange: ({ value }) =>
											value === preview.confirmName
												? undefined
												: `Type ${preview.confirmName} exactly.`,
									}}
								>
									{(field) => (
										<div>
											<Label htmlFor="tag-nas-node-confirmation">
												Type the node name exactly: {preview.confirmName}
											</Label>
											<Input
												id="tag-nas-node-confirmation"
												name={field.name}
												className="h-11"
												value={field.state.value}
												onBlur={field.handleBlur}
												onChange={(event) => {
													field.handleChange(event.target.value);
													proposeMutation.reset();
													setJob(undefined);
													setNotice("");
												}}
												autoComplete="off"
												spellCheck={false}
												required
												aria-invalid={!field.state.meta.isValid}
												aria-describedby="tag-nas-confirmation-error"
											/>
											<FieldError
												id="tag-nas-confirmation-error"
												errors={field.state.meta.errors}
											/>
										</div>
									)}
								</form.Field>
								<Button
									id="tag-nas-build-plan"
									type="submit"
									className="h-12 w-full"
								>
									{proposeMutation.isPending
										? "Building tag:nas plan…"
										: "Build tag:nas change plan"}
								</Button>
							</fieldset>
						) : (
							<p className="hub-caption">
								This node cannot be tagged. No plan was built and no approval
								was sent. Existing tags or identity are left alone.
							</p>
						)}
						<Button
							type="button"
							variant="ghost"
							disabled={busy}
							className="h-11 w-full"
							onClick={resetReview}
						>
							Edit node selection
						</Button>
					</div>
				)}

				{stage === "plan" && preview && job && (
					<TailscaleTagPlanReview
						preview={preview}
						job={job}
						busy={writesDisabled}
						onApprove={() => {
							if (online) approveMutation.mutate(job);
						}}
						onBack={resetReview}
					/>
				)}
				{stage === "done" && preview && job && (
					<TailscaleTagOutcome preview={preview} job={job} />
				)}
			</form>
			{(previewMutation.isPending ||
				proposeMutation.isPending ||
				approveMutation.isPending) && (
				<output className="block hub-caption">
					{previewMutation.isPending
						? "Reading the selected node for preview…"
						: proposeMutation.isPending
							? "Building the pending plan; no approval has been sent…"
							: "Submitting this exact approval once; no retry will follow…"}
				</output>
			)}
			{notice && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{notice}
				</p>
			)}
			{cancel}
		</div>
	);
}
