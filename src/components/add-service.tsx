import { useForm, useSelector } from "@tanstack/react-form";
import { CheckCircle2, Server } from "lucide-react";
import {
	type Dispatch,
	type ReactNode,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import type { Provider } from "#/lib/adapters/providers";
import { type Infer, object, oneOf, string } from "#/lib/checks";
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
import { useDeviceFilter } from "./device-filter";
import {
	type ReceiptLine,
	routeParts,
	type ServiceReceipt,
} from "./device-receipt";
import { DeviceReceiptList } from "./device-receipt-list";
import type { HubService } from "./hub-data";
import { focusStep } from "./hub-dialog";
import type { DesktopPage } from "./hub-navigation";
import { Details } from "./hub-panels";
import { receipt } from "./kind-choice";
import { appPages } from "./network-tables";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { FieldError, StepBar } from "./onboarding-parts";
import {
	firstWish,
	needsCheck,
	type ReviewedRoute,
	type RouteSuggestion,
	RouteWishes,
	reviewedRoute,
	runReviewedRoute,
	suggestRoute,
} from "./reviewed-route";
import { appConnections, serviceReceiptLines } from "./service-receipt";
import type { ServiceSuggestionDraft } from "./source-suggestions-model";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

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
const containerSchema = serviceSchema.superRefine((values, add) => {
	if (!values.container)
		add(["container"], "Enter the existing Docker container name.");
});
type ServiceForm = Infer<typeof serviceSchema>;

type Step = "host" | "service" | "hostname" | "review" | "done";
const stepTitles = {
	host: "Device",
	service: "Service",
	hostname: "Name",
	review: "Review",
};

/** What approval saves, and what follows it: the wanted parts, or a preview only. */
export function ServiceReview({
	preview,
	sample,
	children,
}: {
	preview: ServicePreview;
	sample: boolean;
	/** What the same button sets up afterwards, instead of a preview that stays unapplied. */
	children?: ReactNode;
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
			{children ?? (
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
						Ancharr records the service without contacting {kb.ip}. The
						container, DNS, proxy and network stay as they are.
					</p>
				</section>
			)}
		</div>
	);
}

/** Record an existing service on a recorded device through review and owner approval. */
export function AddService({
	inventory,
	sample,
	hostId = "",
	linkContainer = false,
	receiptKey = "blank",
	suggestion,
	draft,
	onSaved,
	onSetupRoute,
	onView,
	onUnauthorized,
	providers,
	onConnections,
	receipt: keptReceipt,
	onReceipt,
	onCheck,
}: {
	inventory: KnowledgeArchive["inventory"];
	sample: boolean;
	/** Preselect the device whose panel opened the wizard. */
	hostId?: string;
	/** Link an existing container by recording the service it publishes. */
	linkContainer?: boolean;
	receiptKey?: string;
	/** Validated values from a confirmed Docker reading; the device is always chosen by the admin. */
	suggestion?: ServiceSuggestion;
	/** Strictly observed values from a fresh saved provider reading; never inferred. */
	draft?: ServiceSuggestionDraft;
	onSaved: (service: HubService) => Promise<void>;
	onSetupRoute?: (service: HubService, label: string) => void;
	/** Opens the page that shows the app. */
	onView: (page: DesktopPage) => void;
	/** Saved provider records (no contact); undefined while loading, failed or in the sample. */
	providers?: Provider[];
	/** Opens Connections; omitted for members and in the sample. */
	onConnections?: () => void;
	/** The receipt when the workspace keeps it, so it outlives this dialog. */
	receipt?: ServiceReceipt;
	onReceipt?: Dispatch<SetStateAction<ServiceReceipt | undefined>>;
	/** Checks one saved connection now; omitted for members and in the sample. */
	onCheck?: (providerId: string) => Promise<unknown>;
	onUnauthorized: () => void;
}) {
	const { domain } = inventory;
	const hosts = serviceHosts(inventory);
	const { filtered, controls } = useDeviceFilter(hosts, { scope: "hosts" });
	const schema = linkContainer ? containerSchema : serviceSchema;
	const safeDraftHostId =
		!sample && draft?.hostId && hosts.some((host) => host.id === draft.hostId)
			? draft.hostId
			: "";
	const [formStep, setStep] = useState<Exclude<Step, "done">>(
		hosts.some((host) => host.id === hostId) && !suggestion && !draft
			? "service"
			: "host",
	);
	const [job, setJob] = useState<Job>();
	const [ownReceipt, setOwnReceipt] = useState<ServiceReceipt>();
	const saved = keptReceipt ?? ownReceipt;
	const setSaved = onReceipt ?? setOwnReceipt;
	const step: Step = saved ? "done" : formStep;
	const [suggestedRoute, setSuggestedRoute] = useState<RouteSuggestion>();
	const [wish, setWish] = useState(() => firstWish());
	const [message, setMessage] = useState("");
	const heading = useRef<HTMLHeadingElement>(null);
	const previousStep = useRef(step);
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
						container: sample && linkContainer ? "tautulli" : "",
						label: sample ? "stats" : "",
					}) as ServiceForm,
		validators: { onSubmit: schema },
		onSubmit: async ({ value }) => advance(schema.parse(value)),
	});
	const values = useSelector(form.store, (state) => state.values);
	const submitting = useSelector(form.store, (state) => state.isSubmitting);
	const online = useOnlineStatus();
	const offlineBlocked = !sample && !online;
	const busy = submitting || offlineBlocked;
	const preview = previewService(inventory, values);
	const { hostname } = preview;
	const named = hostname.state === "available" && !sample;
	const route =
		named && step === "review"
			? reviewedRoute(
					{ targetType: "service", targetId: preview.kb.id },
					{
						label: values.label,
						fqdn: hostname.fqdn,
						ip: preview.kb.ip,
						upstream: preview.kb.url,
					},
					suggestedRoute,
					wish,
				)
			: undefined;
	const connected = onCheck
		? appConnections(
				preview.kb,
				hosts.find(({ id }) => id === preview.kb.host),
				providers,
			)
		: [];
	const checks = needsCheck(connected);

	useEffect(() => {
		if (step !== previousStep.current) focusStep(heading.current);
		previousStep.current = step;
	}, [step]);

	function back(to: Exclude<Step, "done">) {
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
				const [pending, offered] = await Promise.all([
					send({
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
					}),
					current.hostname.state === "available"
						? suggestRoute(values.label)
						: undefined,
				]);
				if (!pending) return;
				if (pending.status !== "pending") {
					setMessage(
						"This service is already saved. Check the action journal in Hub AI.",
					);
					return;
				}
				setJob(pending);
				setSuggestedRoute(offered);
				setWish(firstWish(offered));
			}
			return setStep("review");
		}
		let done: Job | undefined;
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
			done = result;
		}
		const service: HubService = current.kb;
		setSaved({
			key: receiptKey,
			service,
			at: done?.steps?.find(
				({ name, status }) => name === "verify" && status === "succeeded",
			)?.createdAt,
			job: done?.id,
			label:
				current.hostname.state === "available"
					? values.label.toLowerCase()
					: "",
			...(route && routeParts(Boolean(route.input.proxy))),
		});
		setJob(undefined);
		await refreshed(service);
		// Not awaited: the receipt shows each part, and the form is free for the next service.
		if (!sample) void setUp(service, route);
	}

	async function refreshed(service: HubService) {
		try {
			await onSaved(service);
		} catch {
			setMessage("Saved. Refresh the knowledge base to update the inventory.");
		}
	}

	/** The rest of the approved review, in order. A route that stops never stops the checks. */
	async function setUp(service: HubService, route?: ReviewedRoute) {
		const end =
			route &&
			(await runReviewedRoute<ServiceReceipt>(
				route,
				(update) =>
					setSaved((was) =>
						was?.service.id === service.id ? update(was) : was,
					),
				onUnauthorized,
			));
		if (end === "signed-out") return;
		if (end === "done") await refreshed(service);
		for (const { id } of checks) await onCheck?.(id);
	}

	const listed =
		saved && inventory.services?.find(({ id }) => id === saved.service.id);
	const savedService = listed ?? saved?.service;
	const savedOn = hosts.find(({ id }) => id === savedService?.host);
	const [app] =
		savedService && !sample
			? appConnections(savedService, savedOn, providers)
			: [];
	const destination = linkContainer
		? appPages.docker
		: app && appPages[app.driver];
	const lines =
		saved &&
		serviceReceiptLines({
			receipt: saved,
			service: listed,
			host: savedOn,
			providers,
			sample,
		});

	/** Each part's own next step. Every change ends in a separate approval. */
	function partActions(all: ReceiptLine[]) {
		if (sample || !saved || !savedService) return {};
		const state = Object.fromEntries(all.map((line) => [line.id, line.state]));
		const action = (text: string, onClick?: () => void) =>
			onClick && (
				<Button
					type="button"
					variant="outline"
					className="h-11 w-full sm:w-auto"
					onClick={onClick}
				>
					{text}
				</Button>
			);
		const route = (text: string) =>
			onSetupRoute
				? action(text, () => onSetupRoute(savedService, saved.label))
				: action("Connect your DNS server", onConnections);
		const settled = (part: string) => part === "done" || part === "skipped";
		return {
			container:
				!settled(state.container) &&
				action("Check the Docker connection", onConnections),
			address:
				state.address === "failed"
					? route("Try the address again")
					: state.address === "open" && !saved.address
						? route("Set up private address")
						: state.address === "skipped" && route("Add a private address"),
			https:
				state.address === "done" &&
				(state.https === "failed" || state.https === "skipped") &&
				route(state.https === "failed" ? "Try HTTPS again" : "Add HTTPS"),
			check:
				!settled(state.check) &&
				action(app ? "Check the connection" : "Connect the app", onConnections),
		};
	}

	function another() {
		form.reset({
			hostId: "",
			name: "",
			category: "",
			port: "",
			scheme: "http",
			container: "",
			label: "",
		});
		setMessage("");
		setStep("host");
		setSaved(undefined);
	}

	const visibleSteps = (
		Object.keys(stepTitles) as (keyof typeof stepTitles)[]
	).filter((s) => s !== "hostname" || domain);
	const nextLabel =
		step === "review"
			? sample
				? "Add to sample"
				: route
					? "Approve and set up"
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
					if (filtered.some((host) => host.id === values.hostId)) {
						setMessage("");
						setStep("service");
					} else setMessage("Choose a host from the devices shown.");
					return;
				}
				void form.handleSubmit();
			}}
		>
			<StepBar
				steps={visibleSteps.map((s) => [
					s,
					s === "service" && linkContainer ? "Container" : stepTitles[s],
				])}
				current={step}
			/>
			{linkContainer && (step === "host" || step === "service") && (
				<p className="hub-caption">
					Link an existing Docker container to its host by recording its HTTP or
					HTTPS service. This adds an inventory entry without deploying or
					changing the container.
				</p>
			)}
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
				{step === "host" &&
					(linkContainer
						? "Which host runs the container?"
						: "Where does it run?")}
				{step === "service" &&
					(linkContainer ? "Container and service details" : "Service details")}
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
							{hosts.length > 0 && controls}
							{filtered.map((h) => (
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
							{hosts.length > 0 && !filtered.length && (
								<output className="hub-caption">
									No devices match these filters.
								</output>
							)}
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
									<Label htmlFor="service-port">
										{linkContainer ? "Published host port" : "Port"}
									</Label>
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
									Container name{" "}
									{!linkContainer && (
										<span className="hub-caption">(optional)</span>
									)}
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
									required={linkContainer}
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
									`${hostname.fqdn} is not used in the inventory. The review shows what can be set up for it.`}
								{hostname.state === "taken" &&
									`${hostname.fqdn} is used by ${hostname.owner} (${hostname.existing}).`}
							</p>
							{hostname.state === "taken" && hostname.suggestion && (
								<Button
									type="button"
									variant="outline"
									className="h-11"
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
					<ServiceReview preview={preview} sample={sample}>
						{named || checks.length ? (
							<RouteWishes
								fqdn={named ? hostname.fqdn : ""}
								ip={preview.kb.ip}
								upstream={preview.kb.url}
								suggestion={named ? suggestedRoute : undefined}
								wish={wish}
								onChange={setWish}
								disabled={busy}
							>
								<p className="hub-caption">
									{checks.length
										? `Monitoring: checks ${checks.map(({ name }) => name).join(", ")} once.`
										: connected.length
											? `Monitoring: ${connected.map(({ name }) => name).join(", ")} already reports this app.`
											: "Monitoring: needs a saved connection to this app. You can add it after saving."}
								</p>
							</RouteWishes>
						) : undefined}
					</ServiceReview>
				</>
			)}

			{saved && savedService && lines && (
				<div
					className="space-y-4 lg:grid lg:grid-cols-2 lg:gap-8 lg:space-y-0"
					data-service-receipt
				>
					<div className="space-y-4">
						<p className="hub-caption wrap-anywhere">
							{savedService.domain ?? savedService.url}
							{savedOn && ` · ${savedOn.name}`}
							{saved.job && ` · Job ${saved.job.slice(0, 8)}`}
						</p>
						{sample && (
							<p className="hub-caption">
								This is an example. Nothing was contacted or changed. Reload to
								reset the sample.
							</p>
						)}
					</div>
					<div className="space-y-4">
						<DeviceReceiptList lines={lines} actions={partActions(lines)} />
						<Button
							type="button"
							className="h-12 w-full"
							onClick={() => onView(destination?.page ?? "services")}
						>
							{destination?.open ?? "View services"}
						</Button>
						<Button
							type="button"
							variant="ghost"
							className="h-11 w-full"
							onClick={another}
						>
							{linkContainer ? "Link another container" : "Add another service"}
						</Button>
					</div>
				</div>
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
						disabled={busy || (step === "host" && !filtered.length)}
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
