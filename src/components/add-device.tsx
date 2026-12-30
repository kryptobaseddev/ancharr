import { useForm, useSelector } from "@tanstack/react-form";
import { AlertCircle, CheckCircle2, Server } from "lucide-react";
import {
	type Dispatch,
	type ReactNode,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import type { Provider } from "#/lib/adapters/providers";
import { type Infer, ipv4Pattern, object, oneOf, string } from "#/lib/checks";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import { acceptsNasReadings, matchNasProviders } from "#/lib/match-providers";
import {
	beginPrivateSnapshotRead,
	getActiveSnapshotOwner,
} from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import {
	type ConnectionEvidence,
	type DeviceProfile,
	hostnameSuggestions,
	type OnboardingPreview,
	type OnboardingValues,
	previewOnboarding,
	profileDefaults,
	type SavedScanDevice,
	savedScanDevices,
	savedScanProfile,
	savedScanSummary,
	switchProfile,
	synologyConnection,
} from "./add-device-plan";
import { DeviceDiscovery } from "./device-discovery";
import { deviceCategory, useDeviceFilter } from "./device-filter";
import {
	type DeviceReceipt,
	type ReceiptLine,
	receiptLines,
	receiptSettled,
	routeParts,
} from "./device-receipt";
import { DeviceReceiptList } from "./device-receipt-list";
import type { HubHost } from "./hub-data";
import { focusStep } from "./hub-dialog";
import { Details } from "./hub-panels";
import { KindChoice, receipt } from "./kind-choice";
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
import { ScanResults } from "./scan-results";
import { refusal, type SetupRunView } from "./setup-agent-client";
import type { DeviceSuggestionDraft } from "./source-suggestions-model";
import { tagNasHostEligible } from "./tailscale-tagging-plan";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Job = Infer<typeof receipt>["job"];

const adminPort = string()
	.regex(/^\d+$/, "Enter a valid admin port.")
	.refine(
		(value) => Number(value) >= 1 && Number(value) <= 65535,
		"Use a port from 1 to 65535.",
	);

const deviceSchema = object({
	name: string()
		.trim()
		.min(2, "Use a device name with at least two letters or numbers.")
		.max(80),
	ip: string("Enter a valid IPv4 address.").regex(
		ipv4Pattern,
		"Enter a valid IPv4 address.",
	),
	port: adminPort,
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

/** A half-filled form, kept while the user is in Connections. */
export interface DeviceFormState {
	key: string;
	values: OnboardingValues;
	profile: DeviceProfile;
	planned?: HubHost;
	step: "device" | "hostname";
}

type Step = "device" | "hostname" | "synology" | "review" | "done";
const stepTitles = { device: "Device", hostname: "Name", review: "Review" };

function sampleDeviceName(profile: DeviceProfile) {
	return profile === "generic" ||
		profile === "storage" ||
		profile === "synology"
		? "Backup NAS"
		: profileDefaults[profile].role;
}

function formatAt(at: string) {
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? at : date.toLocaleString();
}

function rateLimitMessage(response: Response, detail?: string): string {
	const base =
		detail && detail !== "The hub refused the request."
			? detail
			: "Too many actions in a minute. Wait a moment, then try again.";
	const retryAfter = Number.parseInt(
		response.headers.get("retry-after") ?? "",
		10,
	);
	return Number.isFinite(retryAfter) && retryAfter > 0
		? `${base} Retry after ${retryAfter}s.`
		: base;
}

/** A port answer is reachability evidence only. This component remounts when the address changes. */
function HomebridgeCheck({
	ip,
	port,
	disabled,
	onUnauthorized,
}: {
	ip: string;
	port: string;
	disabled: boolean;
	onUnauthorized: () => void;
}) {
	const [message, setMessage] = useState("");
	const [checking, setChecking] = useState(false);
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	const valid = isPrivateIpv4(ip) && adminPort.safeParse(port).success;
	async function check() {
		if (request.current || disabled || !valid) return;
		const controller = new AbortController();
		request.current = controller;
		const owner = getActiveSnapshotOwner();
		setChecking(true);
		setMessage("Checking port…");
		try {
			const { result } = object({
				result: oneOf(["open", "refused", "timeout"]),
			}).parse(
				await sessionRequest(
					"/api/ai/settings?agent",
					{ op: "check-bridge", ip, port: Number(port) },
					controller.signal,
					owner ? beginPrivateSnapshotRead(owner.userId) : undefined,
				),
			);
			setMessage(
				{
					open: "The port answered. Homebridge and the protocol remain unverified.",
					refused: "Connection refused. Check the Homebridge UI port.",
					timeout: "Connection timed out. Check the address and network.",
				}[result],
			);
		} catch (error) {
			if (controller.signal.aborted) return;
			if (error instanceof Response) {
				if (error.status === 401) return onUnauthorized();
				if (error.status === 429) {
					const reason = await refusal(error);
					if (controller.signal.aborted) return;
					setMessage(rateLimitMessage(error, reason?.error));
					return;
				}
				if (error.status === 403) {
					setMessage("Only an administrator can check the port.");
					return;
				}
				if (error.status === 409) {
					setMessage(
						"Check blocked. Choose an allowed address on an approved LAN.",
					);
					return;
				}
			}
			setMessage("Could not check the port. Try again.");
		} finally {
			request.current = null;
			setChecking(false);
		}
	}
	return (
		<div className="space-y-2">
			<p className="hub-caption">
				One TCP check on an approved LAN. Ancharr cannot read or control
				accessories.
			</p>
			<Button
				type="button"
				variant="outline"
				className="h-11 w-full"
				disabled={!valid || disabled || checking}
				onClick={check}
			>
				Check Homebridge port
			</Button>
			<output className="block hub-caption">
				{valid ? message : "Enter a private IPv4 address and a valid port."}
			</output>
		</div>
	);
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

/** Review of the saved entry, and of what follows it: the wanted parts, or a preview only. */
export function OnboardingReview({
	preview,
	sample,
	children,
}: {
	preview: OnboardingPreview;
	sample: boolean;
	/** What the same button sets up afterwards, instead of a preview that stays unapplied. */
	children?: ReactNode;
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
						["Category", deviceCategory(kb.role)],
						["Kind", kb.role],
						["Admin address", kb.url],
						["Status", "Unverified"],
					]}
				/>
			</section>
			{children ?? (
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
			)}
		</div>
	);
}

export function AddDevice({
	inventory,
	sample,
	initialProfile: initialProfileProp,
	draft,
	onSaved,
	onSetupRoute,
	onTagNas,
	onView,
	onOverview,
	onCancel,
	onEnableAlerts,
	onUnauthorized,
	providers,
	scan,
	scanPending = false,
	scanFailed = false,
	onConnections,
	receipt: keptReceipt,
	onReceipt,
	onCheck,
	resume,
}: {
	inventory: KnowledgeArchive["inventory"];
	sample: boolean;
	initialProfile?: DeviceProfile;
	/** Strictly observed values from a fresh saved provider reading; never inferred. */
	draft?: DeviceSuggestionDraft;
	/** Saved provider records (no contact); undefined while loading, failed or in the sample. */
	providers?: Provider[];
	/** The latest saved setup view; reading it never starts discovery. */
	scan?: SetupRunView | null;
	scanPending?: boolean;
	/** The saved setup view could not be read, so nothing is known about a scan. */
	scanFailed?: boolean;
	/** Opens Connections, with the form as typed; omitted for members and in the sample. */
	onConnections?: (form?: DeviceFormState) => void;
	/** The receipt when the workspace keeps it, so it outlives this dialog. */
	receipt?: DeviceReceipt;
	onReceipt?: Dispatch<SetStateAction<DeviceReceipt | undefined>>;
	/** Checks one saved connection now; omitted for members and in the sample. */
	onCheck?: (providerId: string) => Promise<unknown>;
	/** The form as it was before Connections was opened. */
	resume?: DeviceFormState;
	/** Refresh or update the inventory after the reviewed entry is saved. */
	onSaved: (host: HubHost) => Promise<void>;
	onSetupRoute?: (host: HubHost, label: string) => void;
	onTagNas?: (host: HubHost) => void;
	onView: (host: HubHost) => void;
	onOverview: () => void;
	onCancel: () => void;
	onEnableAlerts?: () => void;
	onUnauthorized: () => void;
}) {
	const { domain, hosts = [], network } = inventory;
	const blankProfile = initialProfileProp ?? "generic";
	const initialProfile: DeviceProfile =
		!sample && draft?.profile ? draft.profile : blankProfile;
	const plannedHosts = hosts.filter((h) => h.status === "planned");
	const plannedFilter = useDeviceFilter(plannedHosts, {
		scope: "planned devices",
	});
	const [planned, setPlanned] = useState(resume?.planned);
	const [selectedScan, setSelectedScan] = useState<SavedScanDevice>();
	const scanDevices = savedScanDevices(scan, inventory);
	const scanSummary = savedScanSummary(scan, inventory);
	const [profile, setProfile] = useState(resume?.profile ?? initialProfile);
	const [formStep, setStep] = useState<Exclude<Step, "done">>(
		resume?.step ?? "device",
	);
	const [reviewedPlan, setReviewedPlan] = useState<{
		job: Job;
		values: OnboardingValues;
		preview: OnboardingPreview;
	}>();
	const job = reviewedPlan?.job;
	const [preparing, setPreparing] = useState(false);
	const [ownReceipt, setOwnReceipt] = useState<DeviceReceipt>();
	const saved = keptReceipt ?? ownReceipt;
	const setSaved = onReceipt ?? setOwnReceipt;
	const step: Step = saved ? "done" : formStep;
	const [suggestion, setSuggestion] = useState<RouteSuggestion>();
	const [wish, setWish] = useState(() => firstWish());
	const [message, setMessage] = useState("");
	const heading = useRef<HTMLHeadingElement>(null);
	const entry = useRef<HTMLElement>(null);
	const previousStep = useRef(step);
	const requestSequence = useRef(0);
	const activeRequest = useRef<number | undefined>(undefined);
	const form = useForm({
		defaultValues: (resume?.values ??
			(!sample && draft
				? {
						name: draft.name,
						ip: draft.ip ?? "",
						port: profileDefaults[initialProfile].port,
						scheme: profileDefaults[initialProfile].scheme,
						label: draft.label ?? "",
					}
				: {
						name: sample ? sampleDeviceName(initialProfile) : "",
						ip: sample ? "192.168.1.53" : "",
						port: profileDefaults[initialProfile].port,
						scheme: profileDefaults[initialProfile].scheme,
						label: sample ? (initialProfileProp ?? "backup") : "",
					})) as DeviceForm,
		validators: { onSubmit: deviceSchema },
		onSubmit: async ({ value }) => advance(deviceSchema.parse(value)),
	});
	const values = useSelector(form.store, (state) => state.values);
	const submitting = useSelector(form.store, (state) => state.isSubmitting);
	const online = useOnlineStatus();
	const offlineBlocked = !sample && !online;
	const busy = submitting || preparing || offlineBlocked;
	const preview = previewOnboarding(inventory, values, {
		planned,
		profile,
		...(!sample && { dns: { providers } }),
	});
	const reviewedValues = reviewedPlan?.values ?? values;
	const reviewedPreview = reviewedPlan?.preview ?? preview;
	const { hostname } = reviewedPreview;
	const nameSuggestions =
		!sample && step === "hostname"
			? hostnameSuggestions(inventory, values, {
					planned: planned?.id,
					dns: { providers },
				})
			: [];
	const listed = saved && hosts.find(({ id }) => id === saved.host.id);
	const savedHost = listed ?? saved?.host;
	const lines =
		saved && receiptLines({ receipt: saved, host: listed, providers, sample });
	const ready = lines && receiptSettled(lines);
	const named = hostname.state === "available" && !sample;
	const route =
		named && step === "review"
			? reviewedRoute(
					{ targetType: "host", targetId: reviewedPreview.hostId },
					{
						label: reviewedValues.label,
						fqdn: hostname.fqdn,
						ip: reviewedValues.ip,
						upstream: reviewedPreview.adminTarget,
					},
					suggestion,
					wish,
				)
			: undefined;
	const nasConnections =
		providers && onCheck
			? matchNasProviders(reviewedPreview.kb, providers)
			: [];
	const checks = needsCheck(nasConnections);
	const formKey = draft?.key ?? initialProfileProp ?? "blank";
	const selectedProfile = selectedScan
		? savedScanProfile(selectedScan)
		: profile;
	const openConnections =
		onConnections &&
		(() =>
			onConnections(
				saved
					? undefined
					: {
							key: formKey,
							values: form.state.values,
							profile,
							planned,
							// The review holds a plan that is not kept, so it is made again.
							step: step === "device" || !domain ? "device" : "hostname",
						},
			));

	useEffect(() => {
		if (previousStep.current !== step) focusStep(heading.current);
		previousStep.current = step;
	}, [step]);

	/** Switch profile; only port and protocol still at the old profile's default change. */
	function chooseProfile(next: DeviceProfile) {
		if (next === profile) return;
		const { port, scheme } = switchProfile(form.state.values, profile, next);
		if (
			sample &&
			!form.getFieldMeta("name")?.isDirty &&
			form.state.values.name === sampleDeviceName(profile)
		) {
			form.setFieldValue("name", sampleDeviceName(next), {
				dontUpdateMeta: true,
			});
		}
		form.setFieldValue("port", port);
		form.setFieldValue("scheme", scheme);
		setProfile(next);
	}

	function chooseScan(device: SavedScanDevice) {
		if (busy || activeRequest.current !== undefined) return;
		const profile = savedScanProfile(device);
		const values: DeviceForm = {
			name: device.name,
			ip: device.ip,
			port: profileDefaults[profile].port,
			scheme: profileDefaults[profile].scheme,
			label: "",
		};
		setPlanned(undefined);
		setSelectedScan(device);
		setProfile(profile);
		form.setFieldValue("name", values.name);
		form.setFieldValue("ip", values.ip);
		form.setFieldValue("port", values.port);
		form.setFieldValue("scheme", values.scheme);
		form.setFieldValue("label", values.label);
		setMessage("");
		const parsed = deviceSchema.safeParse(values);
		if (parsed.success && !device.fresh)
			void advance(parsed.data, "hostname", { profile });
		else focusEntry();
	}

	function focusEntry() {
		queueMicrotask(() => entry.current?.focus());
	}

	function enterManually() {
		setPlanned(undefined);
		setSelectedScan(undefined);
		setProfile(blankProfile);
		form.setFieldValue("name", "");
		form.setFieldValue("ip", "");
		form.setFieldValue("port", profileDefaults[blankProfile].port);
		form.setFieldValue("scheme", profileDefaults[blankProfile].scheme);
		form.setFieldValue("label", "");
		setMessage("");
		focusEntry();
	}

	/** A blank form for the next device. */
	function another() {
		setSaved(undefined);
		setPlanned(undefined);
		setSelectedScan(undefined);
		setProfile(blankProfile);
		form.reset({
			name: "",
			ip: "",
			port: profileDefaults[blankProfile].port,
			scheme: profileDefaults[blankProfile].scheme,
			label: "",
		});
		back("device");
	}

	function back(to: Exclude<Step, "done">) {
		activeRequest.current = undefined;
		setPreparing(false);
		setReviewedPlan(undefined);
		setMessage("");
		setStep(to);
	}

	function chooseHostname(label: string) {
		if (busy || activeRequest.current !== undefined) return;
		form.setFieldValue("label", label);
		const parsed = deviceSchema.safeParse({ ...form.state.values, label });
		if (parsed.success) void advance(parsed.data);
	}

	async function send(command: unknown, request: number) {
		if (offlineBlocked) return;
		try {
			return receipt.parse(
				await sessionRequest<unknown>("/api/actions", command),
			).job;
		} catch (error) {
			if (activeRequest.current !== request) return;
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
			setReviewedPlan(undefined);
			setStep("device");
		}
	}

	async function advance(
		values: OnboardingValues,
		from: Exclude<Step, "done"> = formStep,
		selection?: { profile: DeviceProfile; planned?: HubHost },
	) {
		setMessage("");
		const current =
			reviewedPlan && (from === "review" || from === "synology")
				? reviewedPlan.preview
				: previewOnboarding(inventory, values, {
						planned: selection ? selection.planned : planned,
						profile: selection?.profile ?? profile,
						...(!sample && { dns: { providers } }),
					});
		if (current.addressConflict) {
			setStep("device");
			setMessage(current.addressConflict);
			return;
		}
		if (from === "device" && domain) return setStep("hostname");
		if (from === "hostname" && current.hostname.state === "taken") return;
		if (from !== "review" && from !== "synology") {
			if (!sample) {
				if (activeRequest.current !== undefined) return;
				const request = ++requestSequence.current;
				activeRequest.current = request;
				setPreparing(true);
				try {
					const { kb } = current;
					const [pending, offered] = await Promise.all([
						send(
							{
								action: "kb_add_device",
								input: {
									deviceName: kb.name,
									hostId: kb.id,
									ip: kb.ip,
									adminPort: Number(values.port),
									adminScheme: values.scheme,
									role: kb.role,
								},
							},
							request,
						),
						current.hostname.state === "available"
							? suggestRoute(values.label)
							: undefined,
					]);
					if (activeRequest.current !== request || !pending) return;
					if (pending.status !== "pending") {
						setMessage(
							"This device is already saved. Check the action journal in Hub AI.",
						);
						return;
					}
					setReviewedPlan({ job: pending, values, preview: current });
					setSuggestion(offered);
					setWish(firstWish(offered));
				} finally {
					if (activeRequest.current === request) {
						activeRequest.current = undefined;
						setPreparing(false);
					}
				}
			}
			return setStep(selection?.profile === "synology" ? "synology" : "review");
		}
		let done: Job | undefined;
		const approvedValues = reviewedPlan?.values ?? values;
		if (!sample) {
			const approvedPlan = reviewedPlan;
			if (!approvedPlan) return back("device");
			if (activeRequest.current !== undefined) return;
			const request = ++requestSequence.current;
			activeRequest.current = request;
			setPreparing(true);
			let result: Job | undefined;
			try {
				result = await send(
					{
						approve: approvedPlan.job.id,
						planHash: approvedPlan.job.planHash,
					},
					request,
				);
				if (activeRequest.current !== request || !result) return;
			} finally {
				if (activeRequest.current === request) {
					activeRequest.current = undefined;
					setPreparing(false);
				}
			}
			if (
				result.id !== approvedPlan.job.id ||
				result.planHash !== approvedPlan.job.planHash ||
				result.status !== "succeeded"
			) {
				// Keep the warning visible: back() would clear it.
				setReviewedPlan(undefined);
				setStep("device");
				setMessage(
					"Could not confirm the result. Check the action journal in Hub AI before retrying.",
				);
				return;
			}
			done = result;
		}
		const host: HubHost = { ...current.kb, status: "unverified" };
		setSaved({
			key: formKey,
			host,
			at: done?.steps?.find(
				({ name, status }) => name === "verify" && status === "succeeded",
			)?.createdAt,
			job: done?.id,
			label:
				current.hostname.state === "available"
					? approvedValues.label.toLowerCase()
					: "",
			...(route && routeParts(Boolean(route.input.proxy))),
		});
		setReviewedPlan(undefined);
		await refreshed(host);
		// Not awaited: the receipt shows each part, and the form is free for the next device.
		if (!sample) void setUp(host, route);
	}

	async function refreshed(host: HubHost) {
		try {
			await onSaved(host);
		} catch {
			setMessage("Saved. Refresh the knowledge base to update the inventory.");
		}
	}

	/** The rest of the approved review, in order. A route that stops never stops the checks. */
	async function setUp(host: HubHost, route?: ReviewedRoute) {
		const end =
			route &&
			(await runReviewedRoute<DeviceReceipt>(
				route,
				(update) =>
					setSaved((was) => (was?.host.id === host.id ? update(was) : was)),
				onUnauthorized,
			));
		if (end === "signed-out") return;
		if (end === "done") await refreshed(host);
		for (const { id } of checks) await onCheck?.(id);
	}

	/** Each part's own next step. Every one ends in a separate approval. */
	function partActions(all: ReceiptLine[]) {
		const state = Object.fromEntries(all.map((line) => [line.id, line.state]));
		const action = (text: string, onClick: () => void, tagFor?: string) => (
			<Button
				type="button"
				variant="outline"
				className="h-11 w-full sm:w-auto"
				data-tag-nas-open={tagFor}
				onClick={onClick}
			>
				{text}
			</Button>
		);
		if (sample || !saved || !savedHost) return {};
		const { host, label, address } = saved;
		const canStart = (part: string) => part === "failed" || part === "skipped";
		const connections = (text: string) =>
			openConnections && action(text, openConnections);
		const route = (text: string) =>
			onSetupRoute
				? action(text, () => onSetupRoute(host, label))
				: connections("Connect your DNS server");
		return {
			address:
				state.address === "failed"
					? route("Try the address again")
					: state.address === "open" && !address
						? route("Set up private address")
						: state.address === "skipped" && route("Add a private address"),
			https:
				state.address === "done" &&
				canStart(state.https) &&
				route(state.https === "failed" ? "Try HTTPS again" : "Add HTTPS"),
			tag:
				canStart(state.tag) &&
				onTagNas &&
				tagNasHostEligible(savedHost) &&
				action(
					state.tag === "failed" ? "Try the tag again" : "Tag with Tailscale",
					() => onTagNas(savedHost),
					savedHost.id,
				),
			monitoring:
				["open", "failed", "attention"].includes(state.monitoring) &&
				providers &&
				connections(
					matchNasProviders(savedHost, providers).length
						? "Check the connection"
						: profile === "synology"
							? "Connect Synology NAS"
							: "Connect the NAS",
				),
		};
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
				current={step === "synology" ? "review" : step}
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
				{step === "synology" && "Synology setup"}
				{step === "review" && (
					<>
						<CheckCircle2 aria-hidden className="size-5 text-primary" />
						Review setup
					</>
				)}
				{step === "done" && saved && (
					<>
						<CheckCircle2 aria-hidden className="size-5 text-primary" />
						{saved.host.name} is {ready ? "ready" : "saved"}
						{sample && " · Example"}
					</>
				)}
			</h3>

			{step === "device" && (
				<div className="space-y-4 lg:grid lg:grid-cols-2 lg:gap-6 lg:space-y-0">
					<div className="min-w-0 space-y-4">
						{!sample && (
							<DeviceDiscovery
								inventory={inventory}
								onSelect={chooseScan}
								disabled={busy}
								selectedIp={selectedScan?.fresh ? selectedScan.ip : undefined}
								onUnauthorized={onUnauthorized}
							/>
						)}
						<section aria-labelledby="saved-scan-results" className="space-y-3">
							<h4 id="saved-scan-results" className="font-medium">
								Saved scan results
							</h4>
							<p className="hub-caption">
								Opening Add Device never starts a scan.
							</p>
							{!sample && scanSummary && (
								<p className="text-sm font-medium" data-saved-scan-summary>
									{scanSummary.count}{" "}
									{scanSummary.count === 1 ? "device" : "devices"} found
									{scanSummary.network ? ` · ${scanSummary.network}` : ""}
								</p>
							)}
							{scanPending ? (
								<output className="block hub-caption" aria-busy="true">
									Loading saved scan results…
								</output>
							) : scanFailed ? (
								<p className="hub-caption">
									Saved scan results could not be read. Enter the device
									manually, or reload the page to try again.
								</p>
							) : !scan ? (
								<p className="hub-caption">
									No saved scan results yet. Enter the device manually
									{sample ? "." : " or choose an approved LAN above."}
								</p>
							) : scanDevices.length === 0 ? (
								<p className="hub-caption">
									No unrecorded devices in this saved scan. Enter the device
									manually or choose a planned device below.
								</p>
							) : (
								<ScanResults
									devices={scanDevices}
									onSelect={chooseScan}
									disabled={busy}
									selectedIp={
										selectedScan?.fresh ? undefined : selectedScan?.ip
									}
								/>
							)}
						</section>
						{plannedHosts.length > 0 && (
							<section aria-labelledby="planned-devices" className="space-y-2">
								<h4 id="planned-devices" className="font-medium">
									Planned devices
								</h4>
								{(plannedHosts.length > 1 || plannedFilter.active) &&
									plannedFilter.controls}
								{plannedFilter.filtered.length === 0 && (
									<p className="hub-caption">
										No planned devices match these filters.
									</p>
								)}
								{plannedFilter.filtered.map((h) => (
									<button
										key={h.id}
										type="button"
										aria-pressed={planned?.id === h.id}
										className="hub-row w-full"
										disabled={busy}
										onClick={() => {
											chooseProfile("generic");
											setSelectedScan(undefined);
											setPlanned(h);
											form.setFieldValue("name", h.name);
											form.setFieldValue("ip", h.ip);
											setMessage("");
											focusEntry();
										}}
									>
										<span className="hub-icon text-primary">
											<Server aria-hidden />
										</span>
										<span>
											{h.name}
											<span className="hub-caption block">
												Planned · {h.ip} · {h.role}
											</span>
										</span>
									</button>
								))}
							</section>
						)}
						{planned && (
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={enterManually}
							>
								Enter another device
							</Button>
						)}
						<Button
							type="button"
							variant="ghost"
							className="h-11 w-full"
							disabled={busy}
							onClick={enterManually}
						>
							Enter address manually
						</Button>
					</div>
					<section
						ref={entry}
						tabIndex={-1}
						aria-label="Device details entry"
						className="space-y-4 rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
					>
						{selectedScan && (
							<div
								id="device-scan-provenance"
								className="space-y-2 rounded-lg border px-3 py-2"
							>
								<p className="hub-caption">
									Original values from the selected scan result. Edits below are
									manual.
								</p>
								<Details
									fields={[
										[
											"Name",
											`${selectedScan.name || "Not reported"} · ${selectedScan.nameSource}`,
										],
										[
											"Address",
											`${selectedScan.ip} · ${selectedScan.fresh ? "LAN" : "Saved"} scan result`,
										],
										[
											"Likely type",
											`${selectedScan.likelyType} · ${selectedScan.typeSource}`,
										],
										["Seen", formatAt(selectedScan.seenAt)],
										[
											"Protocol and admin port",
											`${profileDefaults[selectedProfile].scheme.toUpperCase()} ${profileDefaults[selectedProfile].port} · ${selectedProfile === "synology" ? "Synology DSM" : "Generic"} defaults, not reported by the scan`,
										],
									]}
								/>
							</div>
						)}
						{!planned && (
							<fieldset disabled={busy} className="space-y-2">
								<legend className="font-medium">Device type</legend>
								{(Object.keys(profileDefaults) as DeviceProfile[]).map(
									(value) => (
										<label key={value} className="hub-row w-full">
											<input
												type="radio"
												name="device-profile"
												value={value}
												checked={profile === value}
												onChange={() => chooseProfile(value)}
											/>
											<span>
												{value === "generic"
													? "Generic device"
													: value === "synology"
														? "Synology DSM"
														: profileDefaults[value].role}
												<span className="hub-caption block">
													{profileDefaults[value].hint}
												</span>
											</span>
										</label>
									),
								)}
								<p className="hub-caption">
									Changes only defaults you have not edited. Your port and
									protocol are kept.
								</p>
							</fieldset>
						)}
						<p className="hub-caption">
							Enter an initialized device. Ancharr checks for duplicate names
							and addresses in the saved inventory.
							{profile === "homebridge" &&
								" If Homebridge shares a recorded host, use Add service on that host and enter Smart Home as its category."}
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
											onChange={(event) =>
												field.handleChange(event.target.value)
											}
											placeholder={sampleDeviceName(profile)}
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
							{profile === "homebridge" && !sample && (
								<HomebridgeCheck
									key={preview.adminTarget}
									ip={values.ip}
									port={values.port}
									disabled={busy}
									onUnauthorized={onUnauthorized}
								/>
							)}
							<Button type="submit" className="mt-2 h-12 w-full">
								Continue
							</Button>
							<Button
								type="button"
								variant="ghost"
								className="h-11 w-full"
								onClick={onCancel}
							>
								Cancel
							</Button>
						</fieldset>
					</section>
				</div>
			)}

			{step === "hostname" && domain && (
				<fieldset disabled={busy} className="space-y-3">
					<p className="hub-caption">
						Optional. Pick a name in your private zone. Ancharr checks it
						against the KB and saved DNS readings; nothing is created or
						contacted.
					</p>
					{nameSuggestions.length > 0 && (
						<section
							aria-labelledby="suggested-hostnames"
							className="space-y-2"
						>
							<h4 id="suggested-hostnames" className="font-medium">
								Suggested names
							</h4>
							<div className="divide-y rounded-md border px-3">
								{nameSuggestions.map(({ label, check }) => (
									<button
										key={label}
										type="button"
										className="hub-row min-h-11 w-full gap-3 py-2"
										aria-pressed={values.label.trim().toLowerCase() === label}
										data-hostname-suggestion={label}
										data-hostname-state={check.state}
										onClick={() => chooseHostname(label)}
									>
										{check.state === "available" ? (
											<CheckCircle2
												aria-hidden
												className="size-5 shrink-0 text-primary"
											/>
										) : (
											<AlertCircle
												aria-hidden
												className="size-5 shrink-0 text-(--ancharr-warning)"
											/>
										)}
										<span className="min-w-0 flex-1">
											<strong className="block wrap-anywhere">
												{label}.{domain}
											</strong>
											<span className="hub-caption block">
												{check.state === "available"
													? "Available"
													: check.state === "taken"
														? "Already in use"
														: "Availability unknown"}
											</span>
										</span>
									</button>
								))}
							</div>
						</section>
					)}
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
								{hostname.fqdn} is not in the KB
								{sample ? "." : " or fresh saved DNS readings."}
							</span>
						)}
						{hostname.state === "unknown" && (
							<span className="flex gap-2 text-(--ancharr-warning)">
								<AlertCircle aria-hidden className="size-5 shrink-0" />
								{hostname.reason} You can continue by IP only or refresh the
								saved readings in Connections.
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
								{hostname.fqdn} is already in use ({hostname.owner}). No
								settings have changed.
							</p>
							<Details
								fields={[
									["Conflict source", hostname.source],
									["Existing record", hostname.existing],
									[
										"Requested target",
										network?.dns?.wildcardTarget || values.ip,
									],
									["Suggested name", hostname.suggestion],
									["DNS reading", hostname.dnsNotice],
								]}
							/>
							{hostname.suggestion && (
								<Button
									id="device-suggestion-button"
									type="button"
									className="h-12 w-full"
									onClick={() =>
										chooseHostname(hostname.suggestion?.split(".")[0] ?? "")
									}
								>
									Use {hostname.suggestion}
								</Button>
							)}
							<Button
								type="button"
								variant="ghost"
								className="h-11 w-full"
								onClick={() => chooseHostname("")}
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

			{(step === "review" || step === "synology") && (
				<>
					{!sample && (
						<OfflineReadOnlyNotice message="Saving devices is disabled while offline." />
					)}
					<OnboardingReview preview={reviewedPreview} sample={sample}>
						{named || checks.length ? (
							<RouteWishes
								fqdn={named ? hostname.fqdn : ""}
								ip={reviewedValues.ip}
								upstream={reviewedPreview.adminTarget}
								suggestion={named ? suggestion : undefined}
								wish={wish}
								onChange={setWish}
								disabled={busy}
							>
								{acceptsNasReadings(reviewedPreview.kb.role) && (
									<p className="hub-caption">
										{checks.length
											? `Monitoring: checks ${checks.map(({ name }) => name).join(", ")} once.`
											: nasConnections.length
												? `Monitoring: ${nasConnections.map(({ name }) => name).join(", ")} already reports this address.`
												: "Monitoring: a NAS needs a saved connection with its own sign-in. You can add it after saving."}
									</p>
								)}
							</RouteWishes>
						) : undefined}
					</OnboardingReview>
					{profile === "synology" && (
						<NasConnection
							ip={reviewedValues.ip}
							sample={sample}
							providers={providers}
							onConnections={openConnections}
						/>
					)}
					<Button type="submit" disabled={busy} className="h-12 w-full">
						{busy
							? "Saving…"
							: sample
								? "Add to sample"
								: step === "synology"
									? "Add device"
									: route
										? "Approve and set up"
										: "Approve and save device"}
					</Button>
					<Button
						type="button"
						disabled={busy}
						variant="ghost"
						className="h-11 w-full"
						onClick={() =>
							back(step === "synology" || !domain ? "device" : "hostname")
						}
					>
						Back
					</Button>
				</>
			)}

			{saved && savedHost && lines && (
				<div
					className="space-y-4 lg:grid lg:grid-cols-2 lg:gap-8 lg:space-y-0"
					data-device-receipt
				>
					<div className="space-y-4">
						<p className="hub-caption wrap-anywhere">
							{savedHost.url ?? savedHost.ip}
							{savedHost.role !== UNKNOWN_KIND && ` · ${savedHost.role}`}
							{saved.job && ` · Job ${saved.job.slice(0, 8)}`}
						</p>
						{sample && (
							<p className="hub-caption">
								This is an example. Nothing was contacted or changed. Use
								Restart setup demo in More to reset the sample.
							</p>
						)}
						{!sample && saved.host.role === UNKNOWN_KIND && (
							<KindChoice
								hostId={saved.host.id}
								kind={savedHost.role}
								unknown={savedHost.role === UNKNOWN_KIND}
								onSaved={() => onSaved(saved.host)}
								onUnauthorized={onUnauthorized}
							/>
						)}
					</div>
					<div className="space-y-4">
						<DeviceReceiptList lines={lines} actions={partActions(lines)} />
						{!sample && (
							<p className="hub-caption">
								Alerts appear in Ancharr. Push notifications need permission on
								each phone.
							</p>
						)}
						<Button
							type="button"
							className="h-12 w-full"
							onClick={() => onView(saved.host)}
						>
							View device
						</Button>
						<Button
							type="button"
							variant="outline"
							className="h-12 w-full"
							onClick={onOverview}
						>
							Return to overview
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
						<Button
							type="button"
							variant="ghost"
							className="h-11 w-full"
							onClick={another}
						>
							Add another device
						</Button>
					</div>
				</div>
			)}

			{message && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{message}
				</p>
			)}
		</form>
	);
}
