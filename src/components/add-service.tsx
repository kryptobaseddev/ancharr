import { useForm, useSelector } from "@tanstack/react-form";
import { CheckCircle2, Server } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type Infer, object, oneOf, string, uuid } from "#/lib/checks";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import {
	previewService,
	type ServicePreview,
	type ServiceValues,
	serviceHosts,
} from "./add-service-plan";
import {
	portSummary,
	type ServiceSuggestion,
} from "./container-inventory-model";
import type { HubService } from "./hub-data";
import { Details } from "./hub-panels";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { FieldError, StepBar } from "./onboarding-parts";
import type { ServiceSuggestionDraft } from "./source-suggestions-model";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const receipt = object({
	job: object({
		id: uuid(),
		planHash: string().length(64),
		status: oneOf(["pending", "succeeded"]),
	}),
});
type Job = Infer<typeof receipt>["job"];

const serviceSchema = object({
	hostId: string().min(1, "Choose the device that runs this service."),
	name: string()
		.trim()
		.min(2, "Use a service name with at least two letters or numbers.")
		.max(80)
		.refine(
			(value) => /[a-z0-9]/i.test(value),
			"Use at least one letter or number.",
		),
	category: string().trim().min(2, "Enter a category such as Media.").max(40),
	port: string()
		.regex(/^\d+$/, "Enter a valid port.")
		.refine(
			(value) => Number(value) >= 1 && Number(value) <= 65535,
			"Use a port from 1 to 65535.",
		),
	scheme: oneOf(["http", "https"]),
	container: string()
		.trim()
		.refine(
			(value) => !value || /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value),
			"Use the container name exactly as Docker shows it.",
		),
	label: string()
		.max(63)
		.refine(
			(value) =>
				!value || /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(value),
			"Use letters, numbers and interior hyphens only.",
		),
});
type ServiceForm = Infer<typeof serviceSchema>;

type Step = "host" | "service" | "hostname" | "review" | "done";
const stepTitles = {
	host: "Device",
	service: "Service",
	hostname: "Name",
	review: "Review",
};

/** What approval saves and what stays a preview; nothing here is applied to the network. */
export function ServiceReview({
	preview,
	sample,
}: {
	preview: ServicePreview;
	sample: boolean;
}) {
	const { kb, dns, proxy, hostname, hostName } = preview;
	return (
		<div className="space-y-4 lg:grid lg:grid-cols-2 lg:gap-8 lg:space-y-0">
			<section aria-labelledby="service-save">
				<h4 id="service-save" className="font-medium">
					{sample ? "Added to this sample" : "Saved when you approve"}
				</h4>
				<Details
					fields={[
						["Service", kb.name],
						["Inventory ID", kb.id],
						["Category", kb.category],
						["Device", hostName && `${hostName} · ${kb.ip}`],
						["Endpoint", kb.url],
						["Container", kb.container ?? "Not recorded"],
						["Status", "Unverified"],
					]}
				/>
			</section>
			<section aria-labelledby="service-preview">
				<h4 id="service-preview" className="font-medium">
					Preview only · Not applied
				</h4>
				<Details
					fields={[
						[
							"DNS",
							dns
								? `Pending · ${dns.record} · ${dns.provider}`
								: "Skipped · Endpoint only",
						],
						[
							"HTTPS proxy",
							proxy
								? `Pending · ${proxy.route} · ${proxy.provider}`
								: "Skipped",
						],
						["Health check", "Not set up"],
						["Credential", "None requested or stored"],
					]}
				/>
				<p className="hub-caption">
					{hostname.state === "available"
						? `${hostname.fqdn} is only a proposed name. `
						: ""}
					Ancharr records the service without contacting {kb.ip}. The container,
					DNS, proxy and network stay as they are.
				</p>
			</section>
		</div>
	);
}

/** Record an existing service on a recorded device through review and owner approval. */
export function AddService({
	inventory,
	sample,
	hostId = "",
	suggestion,
	draft,
	onSaved,
	onSetupRoute,
	onView,
	onUnauthorized,
}: {
	inventory: KnowledgeArchive["inventory"];
	sample: boolean;
	/** Preselect the device whose panel opened the wizard. */
	hostId?: string;
	/** Validated values from a confirmed Docker reading; the device is always chosen by the admin. */
	suggestion?: ServiceSuggestion;
	/** Strictly observed values from a fresh saved provider reading; never inferred. */
	draft?: ServiceSuggestionDraft;
	onSaved: (service: HubService) => Promise<void>;
	onSetupRoute?: (service: HubService) => void;
	onView: () => void;
	onUnauthorized: () => void;
}) {
	const { domain } = inventory;
	const hosts = serviceHosts(inventory);
	const safeDraftHostId =
		!sample && draft?.hostId && hosts.some((host) => host.id === draft.hostId)
			? draft.hostId
			: "";
	const [step, setStep] = useState<Step>(
		hostId && !suggestion && !draft ? "service" : "host",
	);
	const [job, setJob] = useState<Job>();
	const [saved, setSaved] = useState<{ service: HubService; job?: string }>();
	const [message, setMessage] = useState("");
	const heading = useRef<HTMLHeadingElement>(null);
	const moved = useRef(false);
	// The sample prefill avoids the services and ports the sample already records.
	const form = useForm({
		defaultValues: (suggestion
			? {
					hostId: "",
					name: suggestion.name,
					category: "",
					port: suggestion.port,
					scheme: "http",
					container: suggestion.container,
					label: "",
				}
			: !sample && draft
				? {
						hostId: safeDraftHostId,
						name: draft.name,
						category: draft.category ?? "",
						port: draft.port ?? "",
						scheme: draft.scheme ?? "http",
						container: draft.container ?? "",
						label: draft.label ?? "",
					}
				: {
						hostId: hostId || (sample ? "nas" : ""),
						name: sample ? "Tautulli" : "",
						category: sample ? "Media" : "",
						port: sample ? "8181" : "",
						scheme: "http",
						container: sample ? "tautulli" : "",
						label: sample ? "stats" : "",
					}) as ServiceForm,
		validators: { onSubmit: serviceSchema },
		onSubmit: async ({ value }) => advance(serviceSchema.parse(value)),
	});
	const values = useSelector(form.store, (state) => state.values);
	const submitting = useSelector(form.store, (state) => state.isSubmitting);
	const online = useOnlineStatus();
	const offlineBlocked = !sample && !online;
	const busy = submitting || offlineBlocked;
	const preview = previewService(inventory, values);
	const { hostname } = preview;

	// biome-ignore lint/correctness/useExhaustiveDependencies: focus follows each step change.
	useEffect(() => {
		if (moved.current) heading.current?.focus();
		moved.current = true;
	}, [step]);

	function back(to: Step) {
		setJob(undefined);
		setMessage("");
		setStep(to);
	}

	async function send(command: unknown) {
		if (offlineBlocked) return;
		try {
			return receipt.parse(
				await sessionRequest<unknown>("/api/actions", command),
			).job;
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			const status = error instanceof Response ? error.status : 0;
			setMessage(
				job
					? status === 409
						? "The plan expired or the inventory changed. Nothing was saved. Review again."
						: status === 500
							? "The change could not be verified and was rolled back. Check the action journal in Hub AI before retrying."
							: "Could not confirm the result. Check the action journal in Hub AI before retrying."
					: status === 409
						? "That service ID, device or port is already in the inventory. Nothing was saved."
						: "Unable to prepare this service. Check the details and your session.",
			);
			setJob(undefined);
			setStep("service");
		}
	}

	async function advance(values: ServiceValues) {
		setMessage("");
		const current = previewService(inventory, values);
		if (current.conflict) {
			setStep(current.kb.host ? "service" : "host");
			setMessage(current.conflict);
			return;
		}
		if (step === "service" && domain) return setStep("hostname");
		if (step === "hostname" && current.hostname.state === "taken") return;
		if (step !== "review") {
			if (!sample) {
				const { kb } = current;
				const pending = await send({
					action: "kb_add_service",
					input: {
						serviceName: kb.name,
						serviceId: kb.id,
						hostId: kb.host,
						port: kb.port,
						scheme: values.scheme,
						category: kb.category,
						...(kb.container && { container: kb.container }),
					},
				});
				if (!pending) return;
				if (pending.status !== "pending") {
					setMessage(
						"This service is already saved. Check the action journal in Hub AI.",
					);
					return;
				}
				setJob(pending);
			}
			return setStep("review");
		}
		let jobId: string | undefined;
		if (!sample) {
			if (!job) return back("service");
			const result = await send({ approve: job.id, planHash: job.planHash });
			if (!result) return;
			if (result.id !== job.id || result.status !== "succeeded") {
				setMessage(
					"Could not confirm the result. Check the action journal in Hub AI before retrying.",
				);
				return back("service");
			}
			jobId = result.id;
		}
		const service: HubService = current.kb;
		setSaved({ service, job: jobId });
		setJob(undefined);
		setStep("done");
		try {
			await onSaved(service);
		} catch {
			setMessage("Saved. Refresh the knowledge base to update the inventory.");
		}
	}

	const visibleSteps = (
		Object.keys(stepTitles) as (keyof typeof stepTitles)[]
	).filter((s) => s !== "hostname" || domain);
	const nextLabel =
		step === "review"
			? sample
				? "Add to sample"
				: "Approve and save"
			: step === "hostname" || (step === "service" && !domain)
				? "Review changes"
				: "Continue";

	return (
		<form
			className="mt-5 space-y-4"
			aria-busy={busy}
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				if (busy || step === "done") return;
				// The device step checks only its own choice; later fields are still empty.
				if (step === "host") {
					if (preview.hostName) setStep("service");
					else setMessage("Choose the device that runs this service.");
					return;
				}
				void form.handleSubmit();
			}}
		>
			<StepBar
				steps={visibleSteps.map((s) => [s, stepTitles[s]])}
				current={step}
			/>
			{suggestion && (step === "host" || step === "service") && (
				<p id="service-suggestion" className="hub-caption">
					From the latest confirmed check of {suggestion.sourceName}: container{" "}
					{suggestion.container}
					{suggestion.ports.length
						? `, published TCP ${portSummary(suggestion.ports, true)}`
						: ` · ${portSummary([], suggestion.portsKnown)}`}
					.{" "}
					{suggestion.ports.length > 1 &&
						"Enter the host port the service uses. "}
					Ancharr does not match the Docker connector address to a device, so
					choose the device that runs this container and check each value.
				</p>
			)}
			{!suggestion &&
				!sample &&
				draft &&
				(step === "host" || step === "service" || step === "hostname") && (
					<div
						id="service-suggestion"
						className="space-y-1 rounded-lg border px-3 py-2 text-sm"
					>
						<p className="hub-caption">
							{draft.note} Confirm the host, port, and category before
							approving; Ancharr does not probe or auto-save.
						</p>
						{draft.caveats.map((caveat) => (
							<p key={caveat} className="text-xs text-(--ancharr-warning)">
								{caveat}
							</p>
						))}
					</div>
				)}
			<h3
				ref={heading}
				tabIndex={-1}
				className="flex items-center gap-2 rounded-sm font-semibold outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
			>
				{step === "host" && "Where does it run?"}
				{step === "service" && "Service details"}
				{step === "hostname" && "Choose a hostname"}
				{step === "review" && (
					<>
						<CheckCircle2 aria-hidden className="size-5 text-primary" />
						Review {preview.kb.name}
					</>
				)}
				{step === "done" && saved && (
					<>
						<CheckCircle2 aria-hidden className="size-5 text-primary" />
						{saved.service.name} is in your inventory
					</>
				)}
			</h3>

			{step === "host" && (
				<form.Field name="hostId">
					{(field) => (
						<fieldset
							disabled={busy}
							className="space-y-2"
							aria-describedby="service-host-error"
						>
							<legend className="hub-caption mb-2">
								Choose a recorded device. Planned devices are not listed because
								nothing runs on them yet.
							</legend>
							{hosts.map((h) => (
								<button
									key={h.id}
									type="button"
									aria-pressed={field.state.value === h.id}
									className="hub-row w-full"
									onClick={() => {
										field.handleChange(h.id);
										setMessage("");
									}}
								>
									<span className="hub-icon text-primary">
										<Server aria-hidden />
									</span>
									<span>
										{h.name}
										<span className="hub-caption block">
											{h.role} · {h.ip}
										</span>
									</span>
								</button>
							))}
							{!hosts.length && (
								<p className="hub-caption">
									Add the device first, then record its services.
								</p>
							)}
							<FieldError
								id="service-host-error"
								errors={field.state.meta.errors}
							/>
						</fieldset>
					)}
				</form.Field>
			)}

			{step === "service" && (
				<fieldset disabled={busy} className="space-y-3">
					<p className="hub-caption">
						On {preview.hostName ?? "the chosen device"}. Ancharr checks the ID
						and port against the saved inventory and does not contact the
						service.
					</p>
					<form.Field name="name">
						{(field) => (
							<>
								<Label htmlFor="service-name">Service name</Label>
								<Input
									id="service-name"
									name={field.name}
									className="h-11"
									value={field.state.value}
									onBlur={field.handleBlur}
									onChange={(event) => field.handleChange(event.target.value)}
									placeholder="Tautulli"
									autoComplete="off"
									required
									maxLength={80}
									aria-invalid={!field.state.meta.isValid}
									aria-describedby="service-name-error"
								/>
								<FieldError
									id="service-name-error"
									errors={field.state.meta.errors}
								/>
							</>
						)}
					</form.Field>
					<form.Field name="category">
						{(field) => (
							<>
								<Label htmlFor="service-category">Category</Label>
								<Input
									id="service-category"
									name={field.name}
									className="h-11"
									value={field.state.value}
									onBlur={field.handleBlur}
									onChange={(event) => field.handleChange(event.target.value)}
									placeholder="Media"
									autoComplete="off"
									required
									maxLength={40}
									aria-invalid={!field.state.meta.isValid}
									aria-describedby="service-category-error"
								/>
								<FieldError
									id="service-category-error"
									errors={field.state.meta.errors}
								/>
							</>
						)}
					</form.Field>
					<div className="grid grid-cols-2 gap-3">
						<form.Field name="scheme">
							{(field) => (
								<div>
									<Label htmlFor="service-scheme">Protocol</Label>
									<select
										id="service-scheme"
										name={field.name}
										className="h-11 w-full rounded-md border bg-card px-3"
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) =>
											field.handleChange(
												event.target.value === "https" ? "https" : "http",
											)
										}
									>
										<option value="http">HTTP</option>
										<option value="https">HTTPS</option>
									</select>
								</div>
							)}
						</form.Field>
						<form.Field name="port">
							{(field) => (
								<div>
									<Label htmlFor="service-port">Port</Label>
									<Input
										id="service-port"
										name={field.name}
										className="h-11"
										type="number"
										min={1}
										max={65535}
										autoComplete="off"
										required
										inputMode="numeric"
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) => field.handleChange(event.target.value)}
										aria-invalid={!field.state.meta.isValid}
										aria-describedby="service-port-error"
									/>
									<FieldError
										id="service-port-error"
										errors={field.state.meta.errors}
									/>
								</div>
							)}
						</form.Field>
					</div>
					<form.Field name="container">
						{(field) => (
							<>
								<Label htmlFor="service-container">
									Container name <span className="hub-caption">(optional)</span>
								</Label>
								<Input
									id="service-container"
									name={field.name}
									className="h-11"
									value={field.state.value}
									onBlur={field.handleBlur}
									onChange={(event) =>
										field.handleChange(event.target.value.trim())
									}
									placeholder="tautulli"
									autoComplete="off"
									maxLength={128}
									aria-invalid={!field.state.meta.isValid}
									aria-describedby="service-container-error"
								/>
								<FieldError
									id="service-container-error"
									errors={field.state.meta.errors}
								/>
							</>
						)}
					</form.Field>
				</fieldset>
			)}

			{step === "hostname" && domain && (
				<form.Field name="label">
					{(field) => (
						<fieldset disabled={busy} className="space-y-2">
							<Label htmlFor="service-label">Hostname (optional)</Label>
							<div className="flex items-center gap-2">
								<Input
									id="service-label"
									name={field.name}
									className="h-11"
									value={field.state.value}
									onBlur={field.handleBlur}
									onChange={(event) =>
										field.handleChange(event.target.value.trim().toLowerCase())
									}
									autoComplete="off"
									maxLength={63}
									aria-invalid={!field.state.meta.isValid}
									aria-describedby="service-label-error service-label-status"
								/>
								<span className="hub-caption whitespace-nowrap">.{domain}</span>
							</div>
							<FieldError
								id="service-label-error"
								errors={field.state.meta.errors}
							/>
							<p
								id="service-label-status"
								className="hub-caption"
								aria-live="polite"
							>
								{hostname.state === "none" &&
									"Leave blank to record the endpoint only."}
								{hostname.state === "available" &&
									`${hostname.fqdn} is not used in the inventory. It is only proposed; no DNS record is created.`}
								{hostname.state === "taken" &&
									`${hostname.fqdn} is used by ${hostname.owner} (${hostname.existing}).`}
							</p>
							{hostname.state === "taken" && hostname.suggestion && (
								<Button
									type="button"
									variant="outline"
									onClick={() =>
										field.handleChange(hostname.suggestion?.split(".")[0] ?? "")
									}
								>
									Use {hostname.suggestion}
								</Button>
							)}
						</fieldset>
					)}
				</form.Field>
			)}

			{step === "review" && (
				<>
					{!sample && (
						<OfflineReadOnlyNotice message="Saving services is disabled while offline." />
					)}
					<ServiceReview preview={preview} sample={sample} />
				</>
			)}

			{step === "done" && saved && (
				<>
					<Details
						fields={[
							["Endpoint", saved.service.url],
							[
								"Inventory",
								sample ? "Sample · This tab only" : "Saved · Unverified",
							],
							["DNS and proxy", "Not changed"],
							["Container", "Not changed"],
							["Journal", saved.job && `Job ${saved.job.slice(0, 8)}`],
						]}
					/>
					<p className="hub-caption">
						{sample
							? "Reload to reset the sample. "
							: "Only the inventory entry changed, and it stays Unverified. The journal entry records this change. "}
						Nothing on the device, the container or your network changed.
					</p>
					<Button type="button" className="h-12 w-full" onClick={onView}>
						View services
					</Button>
					{onSetupRoute && (
						<Button
							type="button"
							variant="outline"
							className="h-12 w-full"
							onClick={() => onSetupRoute(saved.service)}
						>
							Set up private route (optional)
						</Button>
					)}
				</>
			)}

			{message && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{message}
				</p>
			)}

			{step !== "done" && (
				<div className="space-y-2">
					<Button
						type="submit"
						disabled={busy || (step === "host" && !hosts.length)}
						className="h-12 w-full"
					>
						{busy ? "Working…" : nextLabel}
					</Button>
					{step !== "host" && (
						<Button
							type="button"
							disabled={busy}
							variant="ghost"
							className="h-11 w-full"
							onClick={() =>
								back(
									step === "review"
										? domain
											? "hostname"
											: "service"
										: step === "hostname"
											? "service"
											: "host",
								)
							}
						>
							Back
						</Button>
					)}
				</div>
			)}
		</form>
	);
}
