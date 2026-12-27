import { useForm, useSelector } from "@tanstack/react-form";
import { AlertCircle, CheckCircle2, Server } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Provider } from "#/lib/adapters/providers";
import { type Infer, ipv4Pattern, object, oneOf, string } from "#/lib/checks";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import { sessionRequest } from "#/lib/owner-request";
import {
	type ConnectionEvidence,
	type DeviceProfile,
	type OnboardingPreview,
	type OnboardingValues,
	previewOnboarding,
	profileDefaults,
	switchProfile,
	synologyConnection,
} from "./add-device-plan";
import type { HubHost } from "./hub-data";
import { Details } from "./hub-panels";
import { KindChoice, receipt } from "./kind-choice";
import { FieldError, StepBar } from "./onboarding-parts";
import type { DeviceSuggestionDraft } from "./source-suggestions-model";
import { tagNasHostEligible } from "./tailscale-tagging-plan";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Job = Infer<typeof receipt>["job"];

const deviceSchema = object({
	name: string()
		.trim()
		.min(2, "Use a device name with at least two letters or numbers.")
		.max(80),
	ip: string("Enter a valid IPv4 address.").regex(
		ipv4Pattern,
		"Enter a valid IPv4 address.",
	),
	port: string()
		.regex(/^\d+$/, "Enter a valid admin port.")
		.refine(
			(value) => Number(value) >= 1 && Number(value) <= 65535,
			"Use a port from 1 to 65535.",
		),
	scheme: oneOf(["https", "http"]),
	label: string()
		.max(63)
		.refine(
			(value) =>
				!value || /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(value),
			"Use letters, numbers and interior hyphens only.",
		),
});
type DeviceForm = Infer<typeof deviceSchema>;

type Step = "device" | "hostname" | "review" | "done";
const stepTitles = { device: "Device", hostname: "Name", review: "Review" };

function formatAt(at: string) {
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? at : date.toLocaleString();
}

/**
 * What saved Synology connection data says about this address. Provider evidence only:
 * it is never shown as pairing, monitoring, HTTPS or hardware verification.
 * `providers` undefined means saved connections could not be read.
 */
export function NasConnection({
	ip,
	sample,
	providers,
	onConnections,
}: {
	ip: string;
	sample: boolean;
	providers?: Provider[];
	onConnections?: () => void;
}) {
	const result = providers && synologyConnection(providers, ip);
	const ambiguous = result && "ambiguous" in result ? result.ambiguous : 0;
	const found: ConnectionEvidence | undefined =
		result && !("ambiguous" in result) ? result : undefined;
	const check = found?.check;
	return (
		<section aria-labelledby="onboard-nas">
			<h4 id="onboard-nas" className="font-medium">
				Synology connection
			</h4>
			<Details
				fields={
					sample
						? [["Saved connection", "Sample · None in this tab"]]
						: !providers
							? [
									[
										"Saved connection",
										"Unavailable · Saved connections not loaded",
									],
								]
							: ambiguous
								? [
										[
											"Saved connection",
											`Ambiguous · ${ambiguous} saved connections use ${ip}`,
										],
									]
								: !found
									? [["Saved connection", `None saved for ${ip}`]]
									: [
											["Saved connection", `${found.name} · Address ${ip}`],
											[
												"Last check",
												check?.state === "succeeded"
													? `Succeeded · ${formatAt(check.at)}`
													: check?.state === "failed"
														? `Did not succeed · ${formatAt(check.at)}`
														: "None recorded",
											],
											["Automatic checks", found.schedule],
										]
				}
			/>
			<p className="hub-caption">
				{found
					? "From the saved connection whose address matches exactly. This is provider data, not a check of this device, its HTTPS or its hardware. "
					: ""}
				Adding the device does not pair, contact or monitor it.
			</p>
			{!sample && providers && !found && onConnections && (
				// Missing or ambiguous: resolve it in Connections, never here.
				<Button
					type="button"
					variant="outline"
					className="h-11 w-full"
					onClick={onConnections}
				>
					Open Connections
				</Button>
			)}
		</section>
	);
}

/** Review of the one saved change and the infrastructure previews that stay unapplied. */
export function OnboardingReview({
	preview,
	sample,
}: {
	preview: OnboardingPreview;
	sample: boolean;
}) {
	const { kb, dns, proxy, probe, hostname } = preview;
	const ipOnly = hostname.state !== "available";
	return (
		<div className="space-y-4 lg:grid lg:grid-cols-2 lg:gap-8 lg:space-y-0">
			<section aria-labelledby="onboard-save">
				<h4 id="onboard-save" className="font-medium">
					{sample ? "Added to this sample" : "Saved when you approve"}
				</h4>
				<Details
					fields={[
						["Device", kb.name],
						["Inventory ID", kb.id],
						["Kind", kb.role],
						["Admin address", kb.url],
						["Status", "Unverified"],
					]}
				/>
			</section>
			<section aria-labelledby="onboard-preview">
				<h4 id="onboard-preview" className="font-medium">
					Preview only · Not applied
				</h4>
				<Details
					fields={[
						[
							"DNS",
							dns
								? `Pending · ${dns.record} · ${dns.provider} ${dns.server}`
								: "Skipped · IP only",
						],
						[
							"HTTPS proxy",
							proxy
								? `Pending · ${proxy.route} · ${proxy.provider}`
								: "Skipped",
						],
						["Health check", `Pending · ${probe} · Not run`],
						["Tailscale", "No change"],
					]}
				/>
				<p className="hub-caption">
					{ipOnly ? "Ancharr will reach this device by IP address. " : ""}
					DNS, proxy and health checks stay pending until a provider is
					connected and you approve a separate plan. Ancharr does not contact{" "}
					{kb.ip} or change network, Tailscale or disk settings.
				</p>
			</section>
		</div>
	);
}

export function AddDevice({
	inventory,
	sample,
	draft,
	onSaved,
	onSetupRoute,
	onTagNas,
	onView,
	onEnableAlerts,
	onUnauthorized,
	providers,
	onConnections,
}: {
	inventory: KnowledgeArchive["inventory"];
	sample: boolean;
	/** Strictly observed values from a fresh saved provider reading; never inferred. */
	draft?: DeviceSuggestionDraft;
	/** Saved provider records (no contact); undefined while loading, failed or in the sample. */
	providers?: Provider[];
	/** Opens Connections; omitted for members and in the sample. */
	onConnections?: () => void;
	/** Refresh or update the inventory after the reviewed entry is saved. */
	onSaved: (host: HubHost) => Promise<void>;
	onSetupRoute?: (host: HubHost) => void;
	onTagNas?: (host: HubHost) => void;
	onView: (host?: HubHost) => void;
	onEnableAlerts?: () => void;
	onUnauthorized: () => void;
}) {
	const { domain, hosts = [], network } = inventory;
	const initialProfile: DeviceProfile =
		!sample && draft?.profile ? draft.profile : "generic";
	const [planned, setPlanned] = useState<HubHost>();
	const [profile, setProfile] = useState<DeviceProfile>(initialProfile);
	const [step, setStep] = useState<Step>("device");
	const [job, setJob] = useState<Job>();
	const [saved, setSaved] = useState<{ host: HubHost; job?: string }>();
	const [message, setMessage] = useState("");
	const heading = useRef<HTMLHeadingElement>(null);
	const moved = useRef(false);
	const form = useForm({
		defaultValues: (!sample && draft
			? {
					name: draft.name,
					ip: draft.ip ?? "",
					port: profileDefaults[initialProfile].port,
					scheme: profileDefaults[initialProfile].scheme,
					label: draft.label ?? "",
				}
			: {
					name: sample ? "Backup NAS" : "",
					ip: sample ? "192.168.1.53" : "",
					port: profileDefaults.generic.port,
					scheme: "https",
					label: sample ? "backup" : "",
				}) as DeviceForm,
		validators: { onSubmit: deviceSchema },
		onSubmit: async ({ value }) => advance(deviceSchema.parse(value)),
	});
	const values = useSelector(form.store, (state) => state.values);
	const busy = useSelector(form.store, (state) => state.isSubmitting);
	const preview = previewOnboarding(inventory, values, {
		planned,
		profile,
	});
	const { hostname } = preview;
	const savedKind =
		hosts.find(({ id }) => id === saved?.host.id)?.role ?? UNKNOWN_KIND;

	// biome-ignore lint/correctness/useExhaustiveDependencies: focus follows each step change.
	useEffect(() => {
		if (moved.current) heading.current?.focus();
		moved.current = true;
	}, [step]);

	/** Switch profile; only port and protocol still at the old profile's default change. */
	function chooseProfile(next: DeviceProfile) {
		if (next === profile) return;
		const { port, scheme } = switchProfile(form.state.values, profile, next);
		form.setFieldValue("port", port);
		form.setFieldValue("scheme", scheme);
		setProfile(next);
	}

	function back(to: Step) {
		setJob(undefined);
		setMessage("");
		setStep(to);
	}

	async function send(command: unknown) {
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
						? "That name or IP address is already in the inventory. Nothing was saved."
						: "Unable to prepare this device. Check the details and your session.",
			);
			setJob(undefined);
			setStep("device");
		}
	}

	async function advance(values: OnboardingValues) {
		setMessage("");
		const current = previewOnboarding(inventory, values, { planned, profile });
		if (current.addressConflict) {
			setStep("device");
			setMessage(current.addressConflict);
			return;
		}
		if (step === "device" && domain) return setStep("hostname");
		if (step === "hostname" && current.hostname.state === "taken") return;
		if (step !== "review") {
			if (!sample) {
				const { kb } = current;
				const pending = await send({
					action: "kb_add_device",
					input: {
						deviceName: kb.name,
						hostId: kb.id,
						ip: kb.ip,
						adminPort: Number(values.port),
						adminScheme: values.scheme,
						role: kb.role,
					},
				});
				if (!pending) return;
				if (pending.status !== "pending") {
					setMessage(
						"This device is already saved. Check the action journal in Hub AI.",
					);
					return;
				}
				setJob(pending);
			}
			return setStep("review");
		}
		let jobId: string | undefined;
		if (!sample) {
			if (!job) return back("device");
			const result = await send({ approve: job.id, planHash: job.planHash });
			if (!result) return;
			if (
				result.id !== job.id ||
				result.planHash !== job.planHash ||
				result.status !== "succeeded"
			) {
				// Keep the warning visible: back() would clear it.
				setJob(undefined);
				setStep("device");
				setMessage(
					"Could not confirm the result. Check the action journal in Hub AI before retrying.",
				);
				return;
			}
			jobId = result.id;
		}
		const host: HubHost = { ...current.kb, status: "unverified" };
		setSaved({ host, job: jobId });
		setJob(undefined);
		setStep("done");
		try {
			await onSaved(host);
		} catch {
			setMessage("Saved. Refresh the knowledge base to update the inventory.");
		}
	}

	const visibleSteps = (
		Object.keys(stepTitles) as (keyof typeof stepTitles)[]
	).filter((s) => s !== "hostname" || domain);

	return (
		<form
			className="mt-5 space-y-4"
			aria-busy={busy}
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				if (!busy && step !== "done") void form.handleSubmit();
			}}
		>
			<StepBar
				steps={visibleSteps.map((s) => [s, stepTitles[s]])}
				current={step}
			/>
			{!sample && draft && (step === "device" || step === "hostname") && (
				<div
					id="device-suggestion"
					className="space-y-1 rounded-lg border px-3 py-2 text-sm"
				>
					<p className="hub-caption">
						{draft.note} Verify every value below before approving; Ancharr does
						not probe or auto-save.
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
				{step === "device" && "Device details"}
				{step === "hostname" && "Choose a hostname"}
				{step === "review" && (
					<>
						<CheckCircle2 aria-hidden className="size-5 text-primary" />
						Review setup
					</>
				)}
				{step === "done" && saved && (
					<>
						<CheckCircle2 aria-hidden className="size-5 text-primary" />
						{saved.host.name} is in your inventory
					</>
				)}
			</h3>

			{step === "device" && (
				<>
					{hosts
						.filter((h) => h.status === "planned")
						.map((h) => (
							<button
								key={h.id}
								type="button"
								aria-pressed={planned?.id === h.id}
								className="hub-row w-full"
								onClick={() => {
									chooseProfile("generic");
									setPlanned(h);
									form.setFieldValue("name", h.name);
									form.setFieldValue("ip", h.ip);
									setMessage("");
								}}
							>
								<span className="hub-icon text-primary">
									<Server aria-hidden />
								</span>
								<span>
									{h.name}
									<span className="hub-caption block">Planned · {h.ip}</span>
								</span>
							</button>
						))}
					{planned && (
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								setPlanned(undefined);
								form.setFieldValue("name", "");
								form.setFieldValue("ip", "");
							}}
						>
							Enter another device
						</Button>
					)}
					{!planned && (
						<fieldset disabled={busy} className="space-y-2">
							<legend className="font-medium">Device type</legend>
							{(
								[
									["generic", "Generic device", "Admin port 9443 by default"],
									[
										"synology",
										"Synology DSM",
										"DSM HTTPS admin port 5001 by default",
									],
								] as const
							).map(([value, title, hint]) => (
								<label key={value} className="hub-row w-full">
									<input
										type="radio"
										name="device-profile"
										value={value}
										checked={profile === value}
										onChange={() => chooseProfile(value)}
									/>
									<span>
										{title}
										<span className="hub-caption block">{hint}</span>
									</span>
								</label>
							))}
							<p className="hub-caption">
								Changes only defaults you have not edited. Your port and
								protocol are kept.
							</p>
						</fieldset>
					)}
					<p className="hub-caption">
						Enter an initialized device. Ancharr checks the name and address
						against the saved inventory, including alias addresses, and does not
						contact the device.
					</p>
					<fieldset disabled={busy} className="space-y-3">
						<form.Field name="name">
							{(field) => (
								<>
									<Label htmlFor="device-name">Device name</Label>
									<Input
										id="device-name"
										name={field.name}
										className="h-11"
										value={field.state.value}
										readOnly={!!planned}
										onBlur={field.handleBlur}
										onChange={(event) => field.handleChange(event.target.value)}
										placeholder="Backup NAS"
										autoComplete="off"
										required
										minLength={2}
										maxLength={80}
										aria-invalid={!field.state.meta.isValid}
										aria-describedby={
											field.state.meta.errors.length
												? "device-name-error"
												: undefined
										}
									/>
									<FieldError
										id="device-name-error"
										errors={field.state.meta.errors}
									/>
								</>
							)}
						</form.Field>
						<form.Field name="ip">
							{(field) => (
								<>
									<Label htmlFor="device-ip">IP address</Label>
									<Input
										id="device-ip"
										name={field.name}
										className="h-11"
										value={field.state.value}
										readOnly={!!planned}
										onBlur={field.handleBlur}
										onChange={(event) =>
											field.handleChange(event.target.value.trim())
										}
										placeholder="192.168.1.53"
										autoComplete="off"
										required
										inputMode="decimal"
										aria-invalid={!field.state.meta.isValid}
										aria-describedby={
											field.state.meta.errors.length
												? "device-ip-error"
												: undefined
										}
									/>
									<FieldError
										id="device-ip-error"
										errors={field.state.meta.errors}
									/>
								</>
							)}
						</form.Field>
						<div className="grid grid-cols-2 gap-3">
							<form.Field name="scheme">
								{(field) => (
									<div>
										<Label htmlFor="device-scheme">Protocol</Label>
										<select
											id="device-scheme"
											name={field.name}
											className="h-11 w-full rounded-md border bg-card px-3"
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) =>
												field.handleChange(
													event.target.value === "http" ? "http" : "https",
												)
											}
										>
											<option value="https">HTTPS</option>
											<option value="http">HTTP</option>
										</select>
									</div>
								)}
							</form.Field>
							<form.Field name="port">
								{(field) => (
									<div>
										<Label htmlFor="device-port">Admin port</Label>
										<Input
											id="device-port"
											name={field.name}
											className="h-11"
											type="number"
											min={1}
											max={65535}
											autoComplete="off"
											required
											value={field.state.value}
											onBlur={field.handleBlur}
											onChange={(event) =>
												field.handleChange(event.target.value)
											}
											aria-invalid={!field.state.meta.isValid}
											aria-describedby={
												field.state.meta.errors.length
													? "device-port-error"
													: undefined
											}
										/>
										<FieldError
											id="device-port-error"
											errors={field.state.meta.errors}
										/>
									</div>
								)}
							</form.Field>
						</div>
						<Button type="submit" className="mt-2 h-12 w-full">
							Continue
						</Button>
					</fieldset>
				</>
			)}

			{step === "hostname" && domain && (
				<fieldset disabled={busy} className="space-y-3">
					<p className="hub-caption">
						Optional. Pick a name in your private zone. Ancharr checks it
						against saved services and devices; nothing is created yet.
					</p>
					<form.Field name="label">
						{(field) => (
							<>
								<Label htmlFor="device-label">Hostname</Label>
								<div className="flex items-center gap-2">
									<Input
										id="device-label"
										name={field.name}
										className="h-11"
										value={field.state.value}
										onBlur={field.handleBlur}
										onChange={(event) =>
											field.handleChange(event.target.value.trim())
										}
										placeholder="IP only"
										autoComplete="off"
										maxLength={63}
										pattern="[a-zA-Z0-9](?:[a-zA-Z0-9\-]*[a-zA-Z0-9])?"
										aria-invalid={
											!field.state.meta.isValid || hostname.state === "taken"
										}
										aria-describedby={
											field.state.meta.errors.length
												? "device-label-error device-label-status"
												: "device-label-status"
										}
									/>
									<span className="hub-caption whitespace-nowrap">
										.{domain}
									</span>
								</div>
								<FieldError
									id="device-label-error"
									errors={field.state.meta.errors}
								/>
							</>
						)}
					</form.Field>
					<p id="device-label-status" aria-live="polite" className="text-sm">
						{hostname.state === "available" && (
							<span className="flex gap-2 text-primary">
								<CheckCircle2 aria-hidden className="size-5 shrink-0" />
								{hostname.fqdn} is not in the saved inventory.
							</span>
						)}
						{hostname.state === "none" && (
							<span className="hub-caption">
								No hostname · Connect by IP only
							</span>
						)}
					</p>
					{hostname.state === "taken" ? (
						<>
							<p
								role="alert"
								className="flex gap-2 text-sm text-(--ancharr-warning)"
							>
								<AlertCircle aria-hidden className="size-5 shrink-0" />
								{hostname.fqdn} already points to {hostname.owner}. No settings
								have changed.
							</p>
							<Details
								fields={[
									["Existing record", hostname.existing],
									[
										"Requested target",
										network?.dns?.wildcardTarget || values.ip,
									],
									["Suggested name", hostname.suggestion],
								]}
							/>
							{hostname.suggestion && (
								<Button
									type="button"
									className="h-12 w-full"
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
							<Button
								type="button"
								variant="ghost"
								className="h-11 w-full"
								onClick={() => form.setFieldValue("label", "")}
							>
								Connect by IP only
							</Button>
						</>
					) : (
						<>
							<Details
								fields={[
									["Zone", domain],
									[
										"DNS target",
										network?.dns?.wildcardTarget || values.ip || undefined,
									],
									["Upstream", preview.adminTarget],
								]}
							/>
							<Button type="submit" className="h-12 w-full">
								{hostname.state === "available"
									? `Use ${hostname.fqdn}`
									: "Continue by IP only"}
							</Button>
						</>
					)}
					<Button
						type="button"
						variant="ghost"
						className="h-11 w-full"
						onClick={() => back("device")}
					>
						Back
					</Button>
				</fieldset>
			)}

			{step === "review" && (
				<>
					<OnboardingReview preview={preview} sample={sample} />
					{profile === "synology" && (
						<NasConnection
							ip={values.ip}
							sample={sample}
							providers={providers}
							onConnections={onConnections}
						/>
					)}
					<Button type="submit" disabled={busy} className="h-12 w-full">
						{busy
							? "Saving…"
							: sample
								? "Add to sample"
								: "Approve and save device"}
					</Button>
					<Button
						type="button"
						disabled={busy}
						variant="ghost"
						className="h-11 w-full"
						onClick={() => back(domain ? "hostname" : "device")}
					>
						Back
					</Button>
				</>
			)}

			{step === "done" && saved && (
				<>
					<Details
						fields={[
							["Address", saved.host.url],
							[
								"Kind",
								saved.host.role === UNKNOWN_KIND ? undefined : saved.host.role,
							],
							[
								"Inventory",
								sample ? "Sample · This tab only" : "Saved · Unverified",
							],
							["DNS and proxy", "Not changed"],
							["Tailscale", "Not changed"],
							["Health check", "Pending · Not run"],
							["Journal", saved.job && `Job ${saved.job.slice(0, 8)}`],
						]}
					/>
					<p className="hub-caption">
						{sample
							? "Use Restart setup demo in More to reset the sample. "
							: "Only the inventory entry changed, and it stays Unverified. The journal entry records this change. "}
						Nothing on the device or your network changed.
					</p>
					{!sample && saved.host.role === UNKNOWN_KIND && (
						<KindChoice
							hostId={saved.host.id}
							kind={savedKind}
							unknown={savedKind === UNKNOWN_KIND}
							onSaved={() => onSaved(saved.host)}
							onUnauthorized={onUnauthorized}
						/>
					)}
					{profile === "synology" && (
						<NasConnection
							ip={saved.host.ip}
							sample={sample}
							providers={providers}
							onConnections={onConnections}
						/>
					)}
					<Button
						type="button"
						className="h-12 w-full"
						onClick={() => onView(saved.host)}
					>
						View device
					</Button>
					{onEnableAlerts && (
						<Button
							type="button"
							variant="outline"
							className="h-12 w-full"
							onClick={onEnableAlerts}
						>
							Set up alerts
						</Button>
					)}
					{onSetupRoute && (
						<Button
							type="button"
							variant="outline"
							className="h-12 w-full"
							onClick={() => onSetupRoute(saved.host)}
						>
							Set up private route (optional)
						</Button>
					)}
					{onTagNas && tagNasHostEligible(saved.host) && (
						<Button
							type="button"
							variant="outline"
							className="h-12 w-full"
							data-tag-nas-open={saved.host.id}
							onClick={() => onTagNas(saved.host)}
						>
							Tag NAS with Tailscale (optional)
						</Button>
					)}
				</>
			)}

			{message && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{message}
				</p>
			)}
		</form>
	);
}
