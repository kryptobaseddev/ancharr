import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import {
	type AISettings,
	modelSetupState,
	needsConsent,
} from "#/lib/ai/settings";
import {
	isPrivateWriteCurrent,
	type PrivateSnapshotReadToken,
} from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { focusIfLost } from "./dialog-focus";
import { rangesToConfirm } from "./live-setup-model";
import { OfflineReadOnlyNotice } from "./offline-notice";
import {
	ProviderSettings,
	providerNames,
	settingsPath,
} from "./provider-settings";
import type { SetupCommand, SetupPace } from "./setup-agent-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export type StartCommand = Extract<SetupCommand, { op: "start" }>;
export type StartFailure = { error: string; problem?: string; cidr?: string };

const MAX_RANGES = 8;
const paces: { id: SetupPace; title: string; detail: string }[] = [
	{
		id: "normal",
		title: "Normal",
		detail: "Up to 16 connections at a time, for at most 5 minutes per scan.",
	},
	{
		id: "slow",
		title: "Slow",
		detail:
			"Up to 2 connections at a time, for at most 30 minutes per scan. Choose this if your router blocks scans.",
	},
];

export function ProviderGuidance(): ReactElement {
	return (
		<>
			<h3 className="font-semibold">Choose your AI provider</h3>
			<p className="hub-caption">
				“Save and test” checks your key and model, sends a short test prompt to
				your provider, then checks read-only access to your briefing. The
				briefing stays on the hub. Your settings are saved only if both checks
				pass.
			</p>
		</>
	);
}

/** Optional model choice. Setup starts and finishes without one. */
export function ModelChoice({
	userId,
	settings,
	failed,
	offline = false,
	onSaved,
	onUnauthorized,
}: {
	userId: string;
	settings?: AISettings;
	failed: boolean;
	/** The hub cannot be asked now, and nothing is saved here. */
	offline?: boolean;
	/** With the token of the request that saved them. */
	onSaved: (settings: AISettings, startedBy: PrivateSnapshotReadToken) => void;
	onUnauthorized: () => void;
}): ReactElement {
	const [editing, setEditing] = useState(false);
	const panel = useId();
	const ready =
		settings?.checked === true &&
		["local-ready", "cloud-ready"].includes(modelSetupState(settings));
	const remote =
		settings &&
		needsConsent(settings.provider, settings.model, settings.ollamaOrigin);
	return (
		<section className="space-y-2" aria-label="AI model">
			<div className="flex flex-wrap items-center gap-x-3">
				<p className="min-w-0 text-sm wrap-anywhere">
					<span className="font-semibold">AI model:</span>{" "}
					{offline
						? "You are offline. Reconnect to choose a model. Setup works without one."
						: failed
							? "Could not be checked. Setup works without a model."
							: !settings
								? "Checking…"
								: ready
									? `${providerNames[settings.provider]} · ${settings.model}`
									: "Optional. Setup works without a model."}
				</p>
				{settings && (
					<Button
						type="button"
						variant="link"
						className="min-h-11 px-0"
						aria-expanded={editing}
						aria-controls={editing ? panel : undefined}
						onClick={() => setEditing((open) => !open)}
					>
						{editing ? "Close" : ready ? "Change model" : "Connect a model"}
					</Button>
				)}
			</div>
			{ready && remote && (
				<p className="hub-caption">
					Setup sends device names, addresses and what services report to{" "}
					{providerNames[settings.provider]}. It never sends keys.
				</p>
			)}
			{settings && editing && (
				<div id={panel} className="setup-card space-y-3">
					<p className="text-sm">
						Setup finds, connects and documents your network without a model.
						One adds explanations, notes and better questions.
					</p>
					<ProviderGuidance />
					<ProviderSettings
						heading="h4"
						userId={userId}
						settings={settings}
						onUnauthorized={onUnauthorized}
						onSave={(next, startedBy) => {
							setEditing(false);
							onSaved(next, startedBy);
						}}
					/>
				</div>
			)}
		</section>
	);
}

/** Loads the saved model for the Start screen. */
export function ModelSection({
	userId,
	onUnauthorized,
}: {
	userId: string;
	onUnauthorized: () => void;
}): ReactElement {
	const cache = useQueryClient();
	const queryKey = ["setup-model", userId];
	const online = useOnlineStatus();
	const { data, isError } = useQuery({
		queryKey,
		enabled: online,
		queryFn: ({ signal }) =>
			sessionRequest<AISettings>(settingsPath, undefined, signal),
		retry: false,
	});
	return (
		<ModelChoice
			userId={userId}
			settings={data}
			failed={isError}
			offline={!online && data === undefined}
			onSaved={(next, startedBy) => {
				if (isPrivateWriteCurrent(startedBy))
					cache.setQueryData(queryKey, next);
			}}
			onUnauthorized={onUnauthorized}
		/>
	);
}

/** The network the owner is on, as they would say it. */
const homeNetwork = (cidr: string) => `Your home network, ${cidr}`;

/**
 * One start action. The networks it scans are always on screen; everything the owner need not
 * decide is folded below it. The slots keep their own forms outside this one.
 */
export function StartForm({
	suggestedRange,
	excludedRanges,
	preferredPace,
	model,
	exits,
	neverContacted = [],
	takeFocus = false,
	start,
}: {
	suggestedRange: string | null;
	excludedRanges: string[];
	/** The pace the owner chose before. */
	preferredPace?: SetupPace | null;
	/** The optional model, shown before Start. */
	model?: ReactNode;
	/** The ways out, right below Start. */
	exits?: ReactNode;
	/** What Ancharr must not contact. The owner manages it under Connections. */
	neverContacted?: readonly string[];
	/** Whether this screen replaced the button that opened it, so focus has to move here. */
	takeFocus?: boolean;
	start: (command: StartCommand) => Promise<StartFailure | null>;
}): ReactElement {
	const id = useId();
	const form = `${id}-form`;
	// A proposal only: what is sent is what the fields hold.
	const [home] = useState(suggestedRange);
	const [rows, setRows] = useState([{ key: 0, value: suggestedRange ?? "" }]);
	const [nextKey, setNextKey] = useState(1);
	const [pace, setPace] = useState<SetupPace>(preferredPace ?? "normal");
	const [tailscale, setTailscale] = useState(false);
	const [tailscaleRange, setTailscaleRange] = useState("");
	const [failure, setFailure] = useState<StartFailure | null>(null);
	const [busy, setBusy] = useState(false);
	const online = useOnlineStatus();
	// A busy button is not disabled for real: that would drop the focus it has.
	const writesDisabled = busy || !online;
	const [open, setOpen] = useState(false);
	const excepted = neverContacted.length > 0;
	// Worth knowing before a scan, and it may only be read after this page is on screen.
	useEffect(() => {
		if (excepted) setOpen(true);
	}, [excepted]);
	const firstRange = useRef<HTMLInputElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const startButton = useRef<HTMLButtonElement>(null);
	const confirmation = useRef<HTMLParagraphElement>(null);
	const confirmed = useRef(false);
	useEffect(() => {
		if (takeFocus) heading.current?.focus();
	}, [takeFocus]);
	const ranges = [
		...new Set(rows.map((row) => row.value.trim()).filter(Boolean)),
	];
	const scanned = [...ranges, ...(tailscale ? [tailscaleRange.trim()] : [])];
	const confirming =
		failure?.problem === "wide" || failure?.problem === "extra";
	useEffect(() => {
		if (confirming) confirmation.current?.focus();
		else {
			// What has to be corrected may be folded away.
			if (failure) setOpen(true);
			// Start is back in the place of the confirmation that had focus.
			if (confirmed.current) focusIfLost(startButton.current);
		}
		confirmed.current = confirming;
	}, [confirming, failure]);

	/** Editing a range withdraws the request to confirm: it was for the ranges shown then. */
	function change(next: typeof rows) {
		setRows(next);
		setFailure(null);
	}

	async function begin(confirmWide: boolean) {
		if (writesDisabled) return;
		const extra = tailscale ? tailscaleRange.trim() : "";
		if (!ranges.length || (tailscale && !extra)) {
			setFailure({
				error: ranges.length
					? "Enter the Tailscale range to scan, or turn that option off."
					: "Enter the range to scan, such as 192.168.1.0/24.",
				...(ranges.length && { problem: "tailscale-empty" }),
			});
			return;
		}
		setBusy(true);
		const failed = await start({
			op: "start",
			ranges: extra ? [...ranges, extra] : ranges,
			pace,
			confirmWide,
			confirmTailscale: tailscale,
		});
		setBusy(false);
		setFailure(
			failed?.problem === "tailscale"
				? {
						...failed,
						error:
							"That is a Tailscale range. To scan it, turn on “Also scan my Tailscale network” and enter it there.",
					}
				: failed,
		);
	}

	const fields = (
		<fieldset className="space-y-3">
			<legend className="font-semibold">Networks to scan</legend>
			<p id={`${id}-hint`} className="hub-caption">
				{home
					? "Proposed from what this hub knows about your network. Only these ranges are scanned."
					: "Ancharr cannot tell which range your home uses. Your router's settings page shows it. Only these ranges are scanned."}
			</p>
			{rows.map((row, index) => (
				<div key={row.key} className="flex items-end gap-2">
					<div className="min-w-0 flex-1 space-y-1.5">
						<Label htmlFor={`${id}-range-${row.key}`}>
							{rows.length > 1 ? `Range ${index + 1}` : "Range"}
						</Label>
						<Input
							ref={index === 0 ? firstRange : undefined}
							id={`${id}-range-${row.key}`}
							className="h-11"
							value={row.value}
							placeholder="192.168.1.0/24"
							form={form}
							autoCapitalize="off"
							autoComplete="off"
							spellCheck={false}
							maxLength={18}
							aria-invalid={
								Boolean(failure) &&
								!confirming &&
								failure?.problem !== "tailscale-empty" &&
								(!failure?.cidr || failure.cidr === row.value.trim())
							}
							aria-describedby={`${id}-hint${failure ? ` ${id}-error` : ""}`}
							onChange={(event) =>
								change(
									rows.map((item) =>
										item.key === row.key
											? { ...item, value: event.target.value }
											: item,
									),
								)
							}
						/>
					</div>
					{rows.length > 1 && (
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-11"
							aria-label={`Remove range ${index + 1}`}
							onClick={() =>
								change(rows.filter((item) => item.key !== row.key))
							}
						>
							<X aria-hidden />
						</Button>
					)}
				</div>
			))}
			{rows.length < MAX_RANGES && (
				<Button
					type="button"
					variant="ghost"
					className="min-h-11"
					onClick={() => {
						change([...rows, { key: nextKey, value: "" }]);
						setNextKey(nextKey + 1);
					}}
				>
					<Plus aria-hidden />
					Add another range
				</Button>
			)}
		</fieldset>
	);

	return (
		<div className="space-y-4 md:space-y-5" aria-busy={busy}>
			<OfflineReadOnlyNotice message="Starting network setup is disabled while offline." />
			<section className="hub-card space-y-3" aria-labelledby="setup-start">
				<header className="space-y-1">
					<p className="auth-eyebrow">Setup</p>
					<h1
						id="setup-start"
						ref={heading}
						tabIndex={-1}
						className="hub-title"
					>
						Set up your network
					</h1>
					<p className="text-sm">
						Ancharr finds your devices and services, connects them, and writes
						down how they fit together.
					</p>
				</header>
				{home ? (
					<div className="flex flex-wrap items-center gap-x-3">
						<ul className="min-w-0 wrap-anywhere">
							{scanned.filter(Boolean).map((cidr) => (
								<li key={cidr}>
									{cidr === home
										? homeNetwork(cidr)
										: cidr === tailscaleRange.trim()
											? `Tailscale, ${cidr}`
											: cidr}
								</li>
							))}
							{pace === "slow" && <li className="hub-caption">Slow pace</li>}
						</ul>
						<Button
							type="button"
							variant="link"
							className="min-h-11 px-0"
							aria-label="Change the network to scan"
							onClick={() => {
								flushSync(() => setOpen(true));
								firstRange.current?.focus();
							}}
						>
							Change
						</Button>
					</div>
				) : (
					fields
				)}
				{model}
				<form
					id={form}
					className="space-y-3"
					noValidate
					// Enter in a field starts here, and never counts as confirming.
					onSubmit={(event) => {
						event.preventDefault();
						if (!writesDisabled) void begin(false);
					}}
				>
					{failure && !confirming && (
						<p
							id={`${id}-error`}
							role="alert"
							className="setup-card text-sm text-(--ancharr-warning)"
						>
							{failure.error}
						</p>
					)}
					{confirming ? (
						<section
							id={`${id}-error`}
							className="setup-card space-y-3"
							aria-labelledby={`${id}-confirm`}
						>
							<p
								id={`${id}-confirm`}
								ref={confirmation}
								tabIndex={-1}
								className="font-medium"
							>
								This scan is larger than usual. By confirming you agree to scan
								every range listed here:
							</p>
							<ul className="list-disc space-y-1 pl-5 text-sm">
								{rangesToConfirm(
									ranges,
									tailscale ? tailscaleRange.trim() : null,
								).map(({ cidr, addresses }) => (
									<li key={cidr}>
										<strong>{cidr}</strong> · {addresses.toLocaleString("en")}{" "}
										addresses
									</li>
								))}
							</ul>
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									className="h-auto min-h-11 max-w-full whitespace-normal"
									disabled={!online}
									aria-disabled={writesDisabled}
									onClick={() => {
										if (!writesDisabled) void begin(true);
									}}
								>
									{busy ? "Starting…" : "Confirm these ranges and start"}
								</Button>
								<Button
									type="button"
									variant="ghost"
									className="min-h-11"
									onClick={() => setFailure(null)}
								>
									Go back
								</Button>
							</div>
						</section>
					) : (
						<Button
							ref={startButton}
							type="submit"
							disabled={!online}
							aria-disabled={writesDisabled}
							className="min-h-11 w-full sm:w-auto"
						>
							{busy ? "Starting…" : "Start setup"}
						</Button>
					)}
				</form>
				<div className="flex flex-wrap gap-2">{exits}</div>
				<p className="hub-caption">
					{scanned.length > 1
						? "Start lets Ancharr scan these networks and check them for changes later, until you remove them under Connections."
						: "Start lets Ancharr scan this network and check it for changes later, until you remove it under Connections."}{" "}
					Other systems change only if you approve it.
				</p>
			</section>
			<details
				className="hub-card"
				open={open}
				onToggle={(event) => setOpen(event.currentTarget.open)}
			>
				<summary className="-my-2.5 min-h-11 cursor-pointer py-2.5 font-semibold">
					Options and limits
				</summary>
				<div className="mt-6 space-y-5">
					{excepted && (
						<p className="text-sm wrap-anywhere">
							Never contacted, as you decided:{" "}
							{neverContacted
								.map((cidr) => cidr.replace(/\/32$/, ""))
								.join(", ")}
							.
						</p>
					)}
					{home && fields}
					<p className="text-sm">
						<a className="hub-link" href="#connections">
							Networks Ancharr may and must not contact
						</a>
					</p>
					<fieldset className="space-y-3">
						<legend className="font-semibold">Tailscale</legend>
						<label className="flex min-h-11 cursor-pointer items-start gap-3">
							<input
								type="checkbox"
								name="tailscale"
								form={form}
								checked={tailscale}
								onChange={(event) => {
									setTailscale(event.target.checked);
									setFailure(null);
								}}
								className="mt-1 size-4 accent-primary"
							/>
							<span className="min-w-0">
								<span className="block font-medium">
									Also scan my Tailscale network
								</span>
								<span className="hub-caption">
									Off unless you turn it on. Tailscale uses addresses in
									100.64.0.0/10, and the scan can reach your devices outside
									this home.
								</span>
							</span>
						</label>
						{tailscale && (
							<div className="space-y-1.5">
								<Label htmlFor={`${id}-tailscale`}>
									Tailscale range to scan
								</Label>
								<Input
									id={`${id}-tailscale`}
									form={form}
									className="h-11"
									value={tailscaleRange}
									placeholder="100.101.102.0/24"
									autoCapitalize="off"
									autoComplete="off"
									spellCheck={false}
									maxLength={18}
									aria-invalid={failure?.problem === "tailscale-empty"}
									aria-describedby={`${id}-tailscale-hint${failure ? ` ${id}-error` : ""}`}
									onChange={(event) => {
										setTailscaleRange(event.target.value);
										setFailure(null);
									}}
								/>
								<p id={`${id}-tailscale-hint`} className="hub-caption">
									Use the first three numbers of one of your Tailscale
									addresses, then .0/24. Only this part of Tailscale is scanned.
								</p>
							</div>
						)}
					</fieldset>

					<fieldset className="space-y-2">
						<legend className="mb-2 font-semibold">Pace</legend>
						{paces.map((option) => (
							<label
								key={option.id}
								className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border bg-background p-3 has-checked:border-primary has-checked:bg-accent"
							>
								<input
									type="radio"
									name="pace"
									form={form}
									value={option.id}
									checked={pace === option.id}
									onChange={() => setPace(option.id)}
									className="mt-1 size-4 accent-primary"
								/>
								<span className="min-w-0">
									<strong className="block font-medium">{option.title}</strong>
									<span className="hub-caption">{option.detail}</span>
								</span>
							</label>
						))}
					</fieldset>

					<section className="space-y-2" aria-labelledby={`${id}-limits`}>
						<h2 id={`${id}-limits`} className="font-semibold">
							What it does and cannot see
						</h2>
						<ul className="list-disc space-y-1 pl-5 text-sm">
							<li>
								It opens common ports and reads pages that need no sign-in. It
								never guesses passwords.
							</li>
							<li>
								It records what it finds in Ancharr, and you can undo that.
							</li>
							{excludedRanges.length > 0 && (
								<li>
									Never scanned: {excludedRanges.join(", ")}, the container's
									own network.
								</li>
							)}
							<li>
								Because Ancharr runs in a container, it cannot see MAC
								addresses, ARP, DHCP leases, mDNS or IPv6 itself. Once Pi-hole
								or Technitium is connected, it uses the device names and MAC
								addresses they know. It also reads MAC addresses from this
								server's device table if you share that, as the installation
								guide shows. Names may resolve differently here than on your
								devices.
							</li>
							<li>
								If Ancharr has its own address on your network (macvlan, common
								on Unraid br0 and Synology), it cannot reach the NAS it runs on.
								Services there may show as “no answer”. You can add them by
								hand.
							</li>
						</ul>
					</section>
				</div>
			</details>
		</div>
	);
}
