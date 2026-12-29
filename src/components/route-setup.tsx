import { useForm, useSelector } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Lock, Network } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { driverLabels, type Provider } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { checkHostname } from "./add-device-plan";
import { focusStep } from "./hub-dialog";
import { Details, type Fields } from "./hub-panels";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { FieldError, StepBar } from "./onboarding-parts";
import {
	approvalCommand,
	parseApprovalResponse,
	parseRouteJobResponse,
	parseRoutePreviewResponse,
	previewCommand,
	provisionCommand,
	type RouteFormValues,
	type RouteJob,
	type RoutePhase,
	type RoutePreview,
	type RouteTarget,
	routeErrorMessage,
	routeFormSchema,
	routeInputFromForm,
	routeInputSchema,
	routeProxyProviders,
	routeSucceeded,
	routeTargets,
} from "./route-setup-plan";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const steps: [string, string][] = [
	["configure", "Configure"],
	["preview", "Preview"],
	["plan", "Plan"],
];
type Stage = "configure" | "preview" | "plan" | "done";

function providerName(providers: Provider[], id: string) {
	const provider = providers.find((item) => item.id === id);
	return provider
		? `${provider.name} · ${driverLabels[provider.driver]}`
		: "Saved connection";
}

function impactFields(
	preview: RoutePreview,
	targetName: string,
	providers: Provider[],
	recordedDomain?: string,
): Fields {
	const { input } = preview;
	return [
		["Target", `${targetName} · ${input.targetType} ${input.targetId}`],
		["Hostname", preview.fqdn],
		["Existing recorded domain", recordedDomain],
		["Zone", preview.zone],
		["DNS connection", providerName(providers, input.dnsProviderId)],
		[
			"DNS impact",
			`${preview.dns === "create" ? "Create" : preview.dns === "matching" ? "Keep matching" : "Conflict"} · ${preview.recordIp}`,
		],
		["Upstream", preview.upstream],
		[
			"Proxy connection",
			input.proxy && providerName(providers, input.proxy.providerId),
		],
		[
			"Proxy impact",
			preview.proxy === "off"
				? "Off · No proxy change"
				: `${preview.proxy === "create" ? "Create" : preview.proxy === "matching" ? "Keep matching" : "Conflict"} · ${preview.upstream}`,
		],
		[
			"Access list / certificate",
			input.proxy &&
				`${input.proxy.accessListId} / ${input.proxy.certificateId}`,
		],
		["Inventory revision", preview.revision],
		[
			"Overwrite protection",
			"Conflicts are blocked; existing records are never overwritten",
		],
	];
}

/** Exact server-derived impact, with an explicit plan-building action when allowed. */
export function RoutePreviewReview({
	preview,
	targetName,
	targetIp,
	providers,
	recordedDomain,
	busy,
	onBack,
	onBuild,
	onKeepPrivateIp,
}: {
	preview: RoutePreview;
	targetName: string;
	targetIp: string;
	providers: Provider[];
	recordedDomain?: string;
	busy: boolean;
	onBack: () => void;
	onBuild: () => void;
	onKeepPrivateIp: () => void;
}) {
	return (
		<>
			<section aria-labelledby="route-impact">
				<h4 id="route-impact" className="font-medium">
					Server preview · Not applied
				</h4>
				<Details
					fields={impactFields(preview, targetName, providers, recordedDomain)}
				/>
			</section>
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
				<>
					<p className="hub-caption">
						Review the exact impact above. Building a plan does not approve it.
					</p>
					<Button
						type="button"
						disabled={busy}
						className="h-12 w-full"
						onClick={onBuild}
					>
						Build change plan
					</Button>
				</>
			) : (
				<>
					<p className="hub-caption">
						This preview cannot be applied. Change the hostname or connections,
						or keep using the recorded private IP {targetIp}. Keeping IP-only
						access applies no route changes.
					</p>
					<Button
						type="button"
						variant="outline"
						disabled={busy}
						className="h-11 w-full"
						onClick={onKeepPrivateIp}
					>
						Keep private IP only
					</Button>
				</>
			)}
			<Button
				type="button"
				variant="ghost"
				disabled={busy}
				className="h-11 w-full"
				onClick={onBack}
			>
				Edit route setup
			</Button>
		</>
	);
}

/** Server job review and undo guidance before the separate approval request. */
export function RoutePlanReview({
	preview,
	job,
	targetName,
	providers,
	recordedDomain,
	busy,
	onApprove,
	onBack,
}: {
	preview: RoutePreview;
	job: RouteJob;
	targetName: string;
	providers: Provider[];
	recordedDomain?: string;
	busy: boolean;
	onApprove: () => void;
	onBack: () => void;
}) {
	return (
		<>
			<section aria-labelledby="route-plan-impact">
				<h4 id="route-plan-impact" className="font-medium">
					Exact plan · Approval required
				</h4>
				<Details
					fields={[
						...impactFields(preview, targetName, providers, recordedDomain),
						["Job", job.id],
						["Job status", job.status],
						["Plan hash", job.planHash],
					]}
				/>
			</section>
			<p className="hub-caption">
				Only the listed Create actions change provider state. Matching items
				stay unchanged, conflicts cannot be approved, and no existing record is
				overwritten. The receipt will include the server&apos;s exact manual
				guidance and route step outcomes.
			</p>
			<Button
				type="button"
				disabled={busy}
				className="h-12 w-full"
				onClick={onApprove}
			>
				Approve exact route changes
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

/** Confirmed job status without inferring health, verification, or public access. */
export function RouteOutcome({
	preview,
	job,
	targetName,
	providers,
	recordedDomain,
	closeLabel = "Close route setup",
	onClose,
}: {
	preview: RoutePreview;
	job: RouteJob;
	targetName: string;
	providers: Provider[];
	recordedDomain?: string;
	closeLabel?: string;
	onClose: () => void;
}) {
	const result = job.result;
	// Success only when status, outcome and the KB record all agree; anything else needs review.
	const succeeded = routeSucceeded(job);
	return (
		<>
			<h3
				className={`flex items-center gap-2 font-semibold ${succeeded ? "text-primary" : "text-(--ancharr-warning)"}`}
			>
				{succeeded ? (
					<CheckCircle2 aria-hidden className="size-5" />
				) : (
					<AlertCircle aria-hidden className="size-5" />
				)}
				{succeeded
					? "Private route change succeeded"
					: "Route outcome needs review"}
			</h3>
			<Details
				fields={[
					...impactFields(preview, targetName, providers, recordedDomain),
					["Job", job.id],
					["Confirmed status", job.status],
					["Route outcome", result?.outcome],
					[
						"KB inventory",
						result
							? result.kbRecorded
								? "Route recorded"
								: "Not recorded"
							: "No result",
					],
				]}
			/>
			<p className="hub-caption">
				{succeeded
					? "The server confirmed this job succeeded. This does not claim a health check or public access."
					: "The server did not confirm success. Approval remains closed; check the action journal and exact guidance before another attempt. Ancharr did not retry."}
			</p>
			{result ? (
				<section aria-labelledby="route-server-guidance">
					<h4 id="route-server-guidance" className="font-medium">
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
				<section aria-labelledby="route-step-outcomes">
					<h4 id="route-step-outcomes" className="font-medium">
						Route step outcomes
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
			<Button type="button" className="h-12 w-full" onClick={onClose}>
				{closeLabel}
			</Button>
		</>
	);
}

/** Deliberate admin-only provisioning from recorded inventory and saved connections. */
export function RouteSetup({
	inventory,
	target,
	providers,
	connectionsBusy,
	connectionsFailed,
	sample,
	isAdmin,
	onReloadConnections,
	onManageConnections,
	onCompleted,
	onOutcome,
	onKeepPrivateIp,
	label = "",
	closeLabel,
	onUnauthorized,
	onClose,
}: {
	inventory: KnowledgeArchive["inventory"];
	target?: RouteTarget;
	providers: Provider[];
	connectionsBusy: boolean;
	connectionsFailed: boolean;
	sample: boolean;
	isAdmin: boolean;
	onReloadConnections: () => Promise<void>;
	onManageConnections: () => void;
	onCompleted: () => Promise<void>;
	/** An approved change: first without an outcome, then the server's receipt or why there is none. */
	onOutcome?: (preview: RoutePreview, outcome?: RouteJob | string) => void;
	/** Instead of onClose when no private name is wanted after all. */
	onKeepPrivateIp?: () => void;
	/** The private name that was already asked for. */
	label?: string;
	closeLabel?: string;
	onUnauthorized: () => void;
	onClose: () => void;
}) {
	const [stage, setStage] = useState<Stage>("configure");
	const [preview, setPreview] = useState<RoutePreview>();
	const [job, setJob] = useState<RouteJob>();
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();
	const heading = useRef<HTMLHeadingElement>(null);
	const moved = useRef(false);
	const targets = routeTargets(inventory);
	const selectedTarget = targets.find(
		(item) => item.key === `${target?.targetType}:${target?.targetId}`,
	);
	const dnsProviders = providers.filter((item) => item.driver === "technitium");
	const proxyProviders = routeProxyProviders(providers, inventory);

	function showError(phase: RoutePhase, error: unknown) {
		if (error instanceof Response && error.status === 401) {
			onUnauthorized();
			return;
		}
		setNotice(routeErrorMessage(phase, error));
	}

	const previewMutation = useMutation({
		mutationFn: async (input: unknown) =>
			parseRoutePreviewResponse(
				await sessionRequest<unknown>(
					"/api/actions",
					previewCommand(routeInputSchema.parse(input)),
				),
			),
		retry: false,
		onSuccess: (result) => {
			setPreview(result);
			setJob(undefined);
			setNotice("");
			setStage("preview");
		},
		onError: (error) => showError("preview", error),
	});
	const provisionMutation = useMutation({
		mutationFn: async (current: RoutePreview) =>
			parseRouteJobResponse(
				await sessionRequest<unknown>(
					"/api/actions",
					provisionCommand(current),
				),
			),
		retry: false,
		onSuccess: (result, current) => {
			setJob(result);
			setNotice("");
			setStage(result.status === "pending" ? "plan" : "done");
			if (result.status !== "pending") onOutcome?.(current, result);
		},
		onError: (error) => {
			showError("provision", error);
			setStage("configure");
			setPreview(undefined);
			setJob(undefined);
		},
	});
	const approveMutation = useMutation({
		onMutate: () => {
			if (preview) onOutcome?.(preview);
		},
		mutationFn: async (current: RouteJob) =>
			parseApprovalResponse(
				await sessionRequest<unknown>("/api/actions", approvalCommand(current)),
				current,
			),
		retry: false,
		onSuccess: async (result) => {
			setJob(result);
			setNotice("");
			setStage("done");
			if (preview) onOutcome?.(preview, result);
			if (routeSucceeded(result)) {
				try {
					await onCompleted();
				} catch {
					setNotice(
						"The route change succeeded, but the inventory could not be refreshed. Reload the workspace before another change.",
					);
				}
			}
		},
		onError: (error) => {
			showError("approve", error);
			if (preview && !(error instanceof Response && error.status === 401))
				onOutcome?.(preview, routeErrorMessage("approve", error));
			setStage("configure");
			setPreview(undefined);
			setJob(undefined);
		},
	});
	const form = useForm({
		defaultValues: {
			target: selectedTarget?.key ?? "",
			label,
			dnsProviderId: "",
			proxyEnabled: false,
			proxyProviderId: "",
			proxyDriver: "none",
			accessListId: "",
			certificateId: "",
		} as RouteFormValues,
		listeners: {
			onChange: () => {
				setStage("configure");
				setPreview(undefined);
				setJob(undefined);
				setNotice("");
			},
		},
		validators: { onSubmit: routeFormSchema },
		onSubmit: ({ value }) => {
			if (!online) return;
			setNotice("");
			try {
				const parsed = routeFormSchema.parse(value);
				previewMutation.mutate(
					routeInputFromForm(parsed, targets, proxyProviders),
				);
			} catch (error) {
				setNotice(
					error instanceof Error
						? error.message
						: "Review the route configuration.",
				);
			}
		},
	});
	const formValues = useSelector(form.store, (state) => state.values);
	const formTarget = targets.find((item) => item.key === formValues.target);
	const selectedProxy = proxyProviders.find(
		(item) => item.id === formValues.proxyProviderId,
	);
	const hostname = checkHostname(
		inventory,
		formValues.label,
		formTarget?.name ?? formValues.label,
		formTarget?.targetType === "host" ? formTarget.targetId : undefined,
		{
			skipService:
				formTarget?.targetType === "service" ? formTarget.targetId : undefined,
			dns: { providers },
		},
	);

	const busy =
		previewMutation.isPending ||
		provisionMutation.isPending ||
		approveMutation.isPending ||
		connectionsBusy;
	const writesDisabled = busy || !online;

	// biome-ignore lint/correctness/useExhaustiveDependencies: stage is the trigger; move focus to the new step heading.
	useEffect(() => {
		if (moved.current) focusStep(heading.current);
		moved.current = true;
	}, [stage]);

	if (sample || !isAdmin) {
		return (
			<section className="hub-card mt-5 space-y-2">
				<h3 className="hub-heading">Administrator access required</h3>
				<p className="hub-caption">
					Private route setup is available only in the signed-in private
					workspace for hub administrators. Sample and agent sessions cannot
					apply these changes.
				</p>
			</section>
		);
	}
	if (!targets.length) {
		return (
			<p className="hub-caption mt-5">
				Record a device or service before setting up a private route. Planned
				devices are not eligible.
			</p>
		);
	}
	if (connectionsFailed) {
		return (
			<section className="mt-5 space-y-3" role="alert">
				<h3 className="hub-heading">Saved connections unavailable</h3>
				<p className="hub-caption">
					Route setup is paused because the saved connection list could not be
					loaded. No preview or change was requested.
				</p>
				<Button
					type="button"
					variant="outline"
					disabled={!online}
					onClick={() => {
						if (online) void onReloadConnections();
					}}
				>
					Reload connections
				</Button>
			</section>
		);
	}
	if (connectionsBusy && !providers.length) {
		return (
			<output className="mt-5 block hub-caption" aria-busy="true">
				Loading saved connections…
			</output>
		);
	}
	if (!dnsProviders.length) {
		return (
			<section className="hub-card mt-5 space-y-3">
				<h3 className="hub-heading">A saved DNS connection is required</h3>
				<p className="hub-caption">
					Pair Technitium DNS in Connections first. Route setup never accepts a
					provider URL, API token, custom zone, or device scan.
				</p>
				<Button type="button" onClick={onManageConnections}>
					Open Connections
				</Button>
			</section>
		);
	}

	const activeTarget = targets.find(
		(item) =>
			item.targetType === preview?.input.targetType &&
			item.targetId === preview.input.targetId,
	);
	return (
		<div className="mt-5 space-y-4">
			<OfflineReadOnlyNotice message="Private route previews and changes are disabled while offline." />
			<StepBar steps={steps} current={stage} />
			<h3
				ref={heading}
				tabIndex={-1}
				className="flex items-center gap-2 rounded-sm font-semibold outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
			>
				<Lock aria-hidden className="size-5 text-primary" />
				{stage === "configure" && "Configure private route"}
				{stage === "preview" && "Review server preview"}
				{stage === "plan" && "Review exact plan"}
				{stage === "done" && "Route setup result"}
			</h3>

			{stage === "configure" && (
				<form
					className="space-y-4"
					aria-busy={busy}
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						if (!writesDisabled) void form.handleSubmit();
					}}
				>
					<p className="hub-caption">
						Uses recorded inventory and your signed-in admin session. The server
						derives the IP, URL, zone and plan from saved records. No device
						scan, arbitrary command, API token, or custom proxy configuration.
					</p>
					<fieldset disabled={writesDisabled} className="space-y-3">
						<form.Field name="target">
							{(field) => (
								<>
									<Label htmlFor="route-target">
										Recorded device or service
									</Label>
									<select
										id="route-target"
										name={field.name}
										className="h-11 w-full rounded-md border bg-card px-3"
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => field.handleChange(event.target.value)}
										required
										aria-invalid={!field.state.meta.isValid}
										aria-describedby="route-target-error"
									>
										<option value="">Choose a target</option>
										{targets.map((item) => (
											<option key={item.key} value={item.key}>
												{item.name} · {item.detail}
											</option>
										))}
									</select>
									<FieldError
										id="route-target-error"
										errors={field.state.meta.errors}
									/>
								</>
							)}
						</form.Field>
						<form.Field name="label">
							{(field) => (
								<>
									<Label htmlFor="route-label">Hostname label</Label>
									<Input
										id="route-label"
										name={field.name}
										className="h-11"
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) =>
											field.handleChange(
												event.target.value.trim().toLowerCase(),
											)
										}
										placeholder="media"
										autoComplete="off"
										required
										maxLength={63}
										aria-invalid={
											!field.state.meta.isValid || hostname.state === "taken"
										}
										aria-describedby="route-label-hint route-label-error route-label-status"
									/>
									<p id="route-label-hint" className="hub-caption">
										Only the label is sent. The server derives and validates the
										full private hostname and zone.
									</p>
									<FieldError
										id="route-label-error"
										errors={field.state.meta.errors}
									/>
								</>
							)}
						</form.Field>
						{hostname.state !== "none" && (
							<div
								id="route-label-status"
								aria-live="polite"
								className="space-y-3 text-sm"
							>
								{hostname.state === "available" && (
									<p className="flex gap-2 text-primary">
										<CheckCircle2 aria-hidden className="size-5 shrink-0" />
										{hostname.fqdn} is not in the KB or fresh saved DNS
										readings.
									</p>
								)}
								{hostname.state === "unknown" && (
									<p className="flex gap-2 text-(--ancharr-warning)">
										<AlertCircle aria-hidden className="size-5 shrink-0" />
										{hostname.reason}
									</p>
								)}
								{hostname.state === "taken" && (
									<>
										<p
											role="alert"
											className="flex gap-2 text-(--ancharr-warning)"
										>
											<AlertCircle aria-hidden className="size-5 shrink-0" />
											{hostname.fqdn} is already in use by {hostname.owner} (
											{hostname.source}). Choose another name, or preview it if
											this is the route you are repairing.
										</p>
										<Details
											fields={[
												["Existing record", hostname.existing],
												["DNS reading", hostname.dnsNotice],
												["Suggested name", hostname.suggestion],
											]}
										/>
										{hostname.suggestion && (
											<Button
												type="button"
												variant="outline"
												className="h-11 w-full"
												onClick={() =>
													form.setFieldValue(
														"label",
														hostname.suggestion?.split(".")[0] ?? "",
													)
												}
											>
												Use {hostname.suggestion}
											</Button>
										)}
									</>
								)}
							</div>
						)}
						<form.Field name="dnsProviderId">
							{(field) => (
								<>
									<Label htmlFor="route-dns">Saved DNS connection</Label>
									<select
										id="route-dns"
										name={field.name}
										className="h-11 w-full rounded-md border bg-card px-3"
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => field.handleChange(event.target.value)}
										required
										aria-invalid={!field.state.meta.isValid}
										aria-describedby="route-dns-error"
									>
										<option value="">Choose a DNS connection</option>
										{dnsProviders.map((item) => (
											<option key={item.id} value={item.id}>
												{item.name} · {driverLabels[item.driver]}
											</option>
										))}
									</select>
									<FieldError
										id="route-dns-error"
										errors={field.state.meta.errors}
									/>
								</>
							)}
						</form.Field>
						<form.Field name="proxyEnabled">
							{(field) => (
								<div>
									<label className="flex min-h-11 items-center gap-3 text-sm font-medium">
										<input
											type="checkbox"
											name={field.name}
											className="size-4"
											checked={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) =>
												field.handleChange(event.target.checked)
											}
											disabled={!proxyProviders.length}
										/>
										Include an HTTPS proxy route (optional)
									</label>
									<p className="hub-caption">
										{proxyProviders.length
											? "Off by default. Matching or conflicting DNS and proxy items are shown before any plan."
											: "No saved NPM or Caddy connection at the recorded ingress. DNS-only preview is available; pair the ingress proxy in Connections to enable this option."}
									</p>
								</div>
							)}
						</form.Field>
						<form.Subscribe selector={(state) => state.values.proxyEnabled}>
							{(enabled) =>
								enabled && (
									<div className="space-y-3 rounded-md border p-3">
										<form.Field name="proxyProviderId">
											{(field) => (
												<>
													<Label htmlFor="route-proxy">
														Saved proxy connection
													</Label>
													<select
														id="route-proxy"
														name={field.name}
														className="h-11 w-full rounded-md border bg-card px-3"
														value={field.state.value}
														onBlur={field.handleBlur}
														onChange={(event) => {
															const id = event.target.value;
															const driver = proxyProviders.find(
																(item) => item.id === id,
															)?.driver;
															field.handleChange(id);
															form.setFieldValue(
																"proxyDriver",
																driver === "npm" || driver === "caddy"
																	? driver
																	: "none",
															);
														}}
														required
														aria-invalid={!field.state.meta.isValid}
														aria-describedby="route-proxy-error"
													>
														<option value="">Choose a proxy connection</option>
														{proxyProviders.map((item) => (
															<option key={item.id} value={item.id}>
																{item.name} · {driverLabels[item.driver]}
															</option>
														))}
													</select>
													<FieldError
														id="route-proxy-error"
														errors={field.state.meta.errors}
													/>
												</>
											)}
										</form.Field>
										{selectedProxy?.driver === "npm" && (
											<>
												<div className="grid grid-cols-2 gap-3">
													{(["accessListId", "certificateId"] as const).map(
														(name) => (
															<form.Field key={name} name={name}>
																{(field) => {
																	const label =
																		name === "accessListId"
																			? "Access list ID"
																			: "Certificate ID";
																	return (
																		<div>
																			<Label htmlFor={`route-${name}`}>
																				{label}
																			</Label>
																			<Input
																				id={`route-${name}`}
																				name={field.name}
																				type="number"
																				min={1}
																				max={2_147_483_647}
																				step={1}
																				inputMode="numeric"
																				className="h-11"
																				value={field.state.value}
																				onBlur={field.handleBlur}
																				onChange={(event) =>
																					field.handleChange(event.target.value)
																				}
																				required
																				aria-invalid={!field.state.meta.isValid}
																				aria-describedby={`route-${name}-hint route-${name}-error`}
																			/>
																			<FieldError
																				id={`route-${name}-error`}
																				errors={field.state.meta.errors}
																			/>
																		</div>
																	);
																}}
															</form.Field>
														),
													)}
												</div>
												<p id="route-accessListId-hint" className="hub-caption">
													Use existing numeric IDs from the selected proxy. Only
													IDs are sent; no credentials or custom proxy
													directives.
												</p>
												<span id="route-certificateId-hint" className="sr-only">
													Existing numeric certificate ID from the selected
													proxy.
												</span>
											</>
										)}
										{selectedProxy?.driver === "caddy" && (
											<p className="hub-caption">
												Caddy uses its separately configured, owner-declared
												HTTPS admin endpoint. No token or NPM-only IDs are
												entered here.
											</p>
										)}
									</div>
								)
							}
						</form.Subscribe>
						<Button type="submit" className="h-12 w-full">
							{previewMutation.isPending
								? "Requesting preview…"
								: "Preview private route"}
						</Button>
					</fieldset>
				</form>
			)}

			{stage === "preview" && preview && activeTarget && (
				<RoutePreviewReview
					preview={preview}
					targetName={activeTarget.name}
					targetIp={activeTarget.ip}
					providers={providers}
					recordedDomain={activeTarget.domain}
					busy={writesDisabled}
					onBack={() => {
						setStage("configure");
						setPreview(undefined);
					}}
					onBuild={() => {
						if (online) provisionMutation.mutate(preview);
					}}
					onKeepPrivateIp={onKeepPrivateIp ?? onClose}
				/>
			)}
			{stage === "plan" && preview && job && activeTarget && (
				<RoutePlanReview
					preview={preview}
					job={job}
					targetName={activeTarget.name}
					providers={providers}
					recordedDomain={activeTarget.domain}
					busy={writesDisabled}
					onApprove={() => {
						if (online) approveMutation.mutate(job);
					}}
					onBack={() => {
						setStage("configure");
						setPreview(undefined);
						setJob(undefined);
					}}
				/>
			)}
			{stage === "done" && preview && job && activeTarget && (
				<RouteOutcome
					preview={preview}
					job={job}
					targetName={activeTarget.name}
					providers={providers}
					recordedDomain={activeTarget.domain}
					closeLabel={closeLabel}
					onClose={onClose}
				/>
			)}
			{(provisionMutation.isPending || approveMutation.isPending) && (
				<output className="block hub-caption">
					{provisionMutation.isPending
						? "Building the server plan…"
						: "Submitting this exact approval…"}
				</output>
			)}
			{notice && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{notice}
				</p>
			)}
			{stage === "configure" && (
				<Button
					type="button"
					variant="ghost"
					className="h-11 w-full"
					disabled={busy}
					onClick={onClose}
				>
					<Network aria-hidden /> Cancel route setup
				</Button>
			)}
		</div>
	);
}
