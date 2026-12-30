import { Pencil, Play, RefreshCw, Trash2, Workflow } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import {
	type Driver,
	driverLabels,
	drivers,
	type Provider,
} from "#/lib/adapters/providers";
import {
	maxDailyTokens,
	type RemovedView,
	type WatchMode,
	watchModes,
} from "#/lib/curator/types";
import {
	type CustomCheck,
	checkOps,
	customCheckPrerequisite,
	describeCheck,
	type RoutinePrerequisite,
	readingKinds,
	type Severity,
	severities,
} from "#/lib/routines/catalog";
import { type BriefingFinding, friendlySource, relativeTime } from "./briefing";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { AddIcon, HeaderAction, PageActions } from "./page-header";
import type {
	CustomCheckRow,
	RoutineRow,
	RunRow,
	useRoutines,
} from "./routines";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Switch } from "./ui/switch";

const intervals = [
	[15, "Every 15 minutes"],
	[60, "Every hour"],
	[360, "Every 6 hours"],
	[1440, "Every day"],
] as const;

type Model = ReturnType<typeof useRoutines>;
type RunFilter = "all" | "findings" | "manual" | "failed";

interface CheckFormState {
	title: string;
	severity: Severity;
	enabled: boolean;
	driver: string;
	providerId: string;
	kind: string;
	name: string;
	field: CustomCheck["when"]["field"];
	label: string;
	op: CustomCheck["when"]["op"];
	value: string;
}

const emptyCheck: CheckFormState = {
	title: "",
	severity: "warning",
	enabled: true,
	driver: "",
	providerId: "",
	kind: "",
	name: "",
	field: "status",
	label: "",
	op: "not-equals",
	value: "",
};

const watchLabels: Record<WatchMode, string> = {
	auto: "Automatic",
	yes: "Yes",
	no: "No",
};

const categoryLabels: Record<string, string> = {
	health: "Health",
	storage: "Storage",
	media: "Media",
	hygiene: "Hygiene",
	governance: "Governance",
	custom: "Custom",
};

function cadenceLabel(minutes: number): string {
	return (
		intervals.find(([value]) => value === minutes)?.[1] ??
		`Every ${minutes} min`
	);
}

function checkToForm(check: CustomCheck): CheckFormState {
	return {
		title: check.title,
		severity: check.severity,
		enabled: check.enabled,
		driver: check.match.driver ?? "",
		providerId: check.match.providerId ?? "",
		kind: check.match.kind ?? "",
		name: check.match.name ?? "",
		field: check.when.field,
		label: check.when.label ?? "",
		op: check.when.op,
		value: check.when.value,
	};
}

function checkScopeSummary(
	check: CustomCheck,
	providers?: readonly Provider[],
): string {
	const providerName = check.match.providerId
		? (providers?.find((p) => p.id === check.match.providerId)?.name ??
			`Connection ${check.match.providerId}`)
		: undefined;
	return (
		[
			providerName,
			check.match.driver && driverLabels[check.match.driver],
			check.match.kind,
			check.match.name && `name contains "${check.match.name}"`,
		]
			.filter(Boolean)
			.join(" · ") || "Any reading item"
	);
}

function routineStatusBadge(routine: RoutineRow): {
	label: string;
	tone: "ok" | "warn" | "critical" | "muted";
} {
	if (!routine.enabled) return { label: "Off", tone: "muted" };
	if (routine.failed) return { label: "Failed", tone: "critical" };
	if (routine.prerequisite && !routine.prerequisite.available)
		return { label: "Prerequisite missing", tone: "warn" };
	if (routine.open > 0) return { label: `${routine.open} open`, tone: "warn" };
	if (!routine.lastRunAt) return { label: "Not run yet", tone: "muted" };
	return { label: "Clear", tone: "ok" };
}

function checkStatusBadge(
	check: CustomCheckRow,
	openCount: number,
): { label: string; tone: "ok" | "warn" | "critical" | "muted" } {
	if (!check.enabled) return { label: "Off", tone: "muted" };
	if (check.prerequisite && !check.prerequisite.available)
		return { label: "Prerequisite missing", tone: "warn" };
	if (openCount > 0)
		return {
			label: `${openCount} open`,
			tone: check.severity === "critical" ? "critical" : "warn",
		};
	return { label: "Ready", tone: "ok" };
}

function badgeClass(tone: "ok" | "warn" | "critical" | "muted" | "sample") {
	return tone === "warn" ? "routine-badge" : `routine-badge ${tone}`;
}

function PrerequisiteNotice({
	prerequisite,
	manage,
	onOpenConnections,
}: {
	prerequisite: RoutinePrerequisite;
	manage: boolean;
	onOpenConnections?: () => void;
}) {
	return (
		<div
			className="routine-prereq"
			data-available={prerequisite.available ? "true" : "false"}
		>
			<div className="min-w-0 flex-1 space-y-0.5">
				<p className="font-medium">
					Requires: {prerequisite.label}{" "}
					<span className={badgeClass(prerequisite.available ? "ok" : "warn")}>
						{prerequisite.available ? "Available" : "Unavailable"}
					</span>
				</p>
				<p className="hub-caption">{prerequisite.detail}</p>
			</div>
			{!prerequisite.available && manage && onOpenConnections && (
				<Button
					variant="outline"
					size="sm"
					className="h-11 shrink-0"
					onClick={onOpenConnections}
				>
					Open Connections
				</Button>
			)}
		</div>
	);
}

function FindingsList({
	findings,
	manage,
	busy,
	onAcknowledge,
}: {
	findings: readonly BriefingFinding[];
	manage: boolean;
	busy: boolean;
	onAcknowledge: (finding: BriefingFinding) => void;
}) {
	if (!findings.length) return null;
	return (
		<details className="rounded-xl border border-(--border) bg-(--card) px-3 py-2">
			<summary className="hub-link min-h-11 cursor-pointer font-medium">
				View {findings.length} open{" "}
				{findings.length === 1 ? "finding" : "findings"}
			</summary>
			<ul className="divide-y divide-(--border) pt-1">
				{findings.map((finding) => (
					<li
						key={finding.fingerprint}
						className="flex flex-wrap items-start justify-between gap-2 py-2.5"
					>
						<div className="min-w-0 flex-1 space-y-0.5">
							<p className="text-sm font-medium wrap-anywhere">
								{finding.title}{" "}
								<span
									className={badgeClass(
										finding.severity === "critical"
											? "critical"
											: finding.severity === "warning"
												? "warn"
												: "muted",
									)}
								>
									{finding.severity}
								</span>
							</p>
							{finding.detail && (
								<p className="hub-caption wrap-anywhere">{finding.detail}</p>
							)}
							<p className="hub-caption">
								{friendlySource(finding.source)}
								{finding.acknowledged ? " · Acknowledged" : ""}
							</p>
						</div>
						{manage && !finding.acknowledged && (
							<Button
								variant="outline"
								size="sm"
								className="h-11 shrink-0"
								disabled={busy}
								aria-label={`Acknowledge ${finding.title}`}
								onClick={() => onAcknowledge(finding)}
							>
								Acknowledge
							</Button>
						)}
					</li>
				))}
			</ul>
		</details>
	);
}

/** Which devices should always answer, and so are worth a notice when they do not. */
function AlwaysOn({ model }: { model: Model }) {
	const devices = model.data?.devices ?? [];
	if (!devices.length) return null;
	return (
		<section className="hub-card" aria-labelledby="always-on">
			<h2 id="always-on" className="hub-heading">
				Expected to be always on
			</h2>
			<p className="hub-caption">
				Ancharr only reports a silent device when it should be on. Automatic
				means yes for a device that runs a recorded service and answers nearly
				every look, and no for phones, laptops and televisions.
			</p>
			<details>
				<summary className="hub-link flex min-h-11 cursor-pointer items-center">
					{devices.filter(({ watched }) => watched).length} of {devices.length}{" "}
					devices are watched
				</summary>
				<ul className="divide-y divide-(--border)">
					{devices.map(({ hostId, name, mode, watched }) => (
						<li key={hostId} className="routine-row">
							<div className="min-w-0 flex-1">
								<p className="font-medium">{name}</p>
								<p className="hub-caption">
									{watched
										? "You are told when it stops answering"
										: "Its silence is not reported"}
								</p>
							</div>
							<select
								aria-label={`${name} is expected to be always on`}
								className="routine-select"
								value={mode}
								disabled={model.busy}
								onChange={(event) =>
									model.send(
										{
											action: "curator-watch",
											hostId,
											mode: event.target.value,
										},
										`${name} updated.`,
									)
								}
							>
								{watchModes.map((value) => (
									<option key={value} value={value}>
										{watchLabels[value]}
									</option>
								))}
							</select>
						</li>
					))}
				</ul>
			</details>
		</section>
	);
}

/** Devices the owner removed that Ancharr does not record again. */
export function RemovedDevices({
	devices,
	busy,
	onRecordAgain,
}: {
	devices: readonly RemovedView[];
	busy: boolean;
	onRecordAgain: (device: RemovedView) => void;
}) {
	if (!devices.length) return null;
	return (
		<section className="hub-card" aria-labelledby="removed-devices">
			<h2 id="removed-devices" className="hub-heading">
				Devices you removed
			</h2>
			<p className="hub-caption">Ancharr does not add these again.</p>
			<ul className="divide-y divide-(--border)">
				{devices.map((device) => (
					<li key={device.hostId} className="routine-row">
						<div className="min-w-0 flex-1">
							<p className="font-medium">{device.name}</p>
							<p className="hub-caption">
								{device.byAddress
									? `Known only by its address ${device.ip}.`
									: `Last recorded at ${device.ip}.`}
							</p>
						</div>
						<Button
							variant="outline"
							className="h-11"
							aria-label={`Record again: ${device.name}`}
							disabled={busy}
							aria-busy={busy || undefined}
							onClick={() => !busy && onRecordAgain(device)}
						>
							Record again
						</Button>
					</li>
				))}
			</ul>
		</section>
	);
}

/** The day's limit for the model's short explanations of network changes. */
function TokenLimit({ model }: { model: Model }) {
	const tokens = model.data?.briefing?.changes?.tokens;
	const [value, setValue] = useState<string | null>(null);
	if (!tokens) return null;
	const shown = value ?? String(tokens.limit);
	const limit = Number(shown);
	const valid = /^\d+$/.test(shown) && limit <= maxDailyTokens;
	return (
		<form
			className="hub-card space-y-3"
			onSubmit={async (event) => {
				event.preventDefault();
				if (model.busy || !valid) return;
				if (
					await model.send(
						{ action: "curator-tokens", limit },
						"Daily limit saved.",
					)
				)
					setValue(null);
			}}
		>
			<div>
				<h2 className="hub-heading">AI explanations</h2>
				<p className="hub-caption">
					When something changed on your network, your AI model may explain it
					in a few sentences. Ancharr does all checks without it. One
					explanation counts as about 1,000 to 2,000 tokens; 0 turns them off.
				</p>
			</div>
			<div className="flex flex-wrap items-end gap-3">
				<div className="space-y-1.5">
					<Label htmlFor="curator-tokens">Most tokens a day</Label>
					<Input
						id="curator-tokens"
						className="h-11 w-40"
						inputMode="numeric"
						autoComplete="off"
						value={shown}
						aria-invalid={!valid}
						aria-describedby="curator-tokens-used"
						onChange={(event) => setValue(event.target.value.trim())}
					/>
				</div>
				<Button
					type="submit"
					variant="outline"
					className="h-11"
					disabled={model.busy}
					aria-busy={model.busy || undefined}
				>
					Save
				</Button>
			</div>
			<p id="curator-tokens-used" className="hub-caption">
				{valid
					? `${tokens.used.toLocaleString("en-US")} counted in the last 24 hours.`
					: "Enter a whole number from 0 to 1,000,000."}
			</p>
		</form>
	);
}

function CheckBuilder({
	model,
	editing,
	form,
	onChange,
	onCancelEdit,
	onSaved,
	providers,
	onOpenConnections,
	titleInputRef,
}: {
	model: Model;
	editing?: CustomCheckRow;
	form: CheckFormState;
	onChange: (next: CheckFormState) => void;
	onCancelEdit: () => void;
	onSaved: () => void;
	providers?: readonly Provider[];
	onOpenConnections?: () => void;
	titleInputRef: React.RefObject<HTMLInputElement | null>;
}) {
	/** Goes with the form it was said about, not with the next one or a corrected one. */
	const about = JSON.stringify([editing?.id, form]);
	const [problem, setProblem] = useState<{ about: string; text: string }>();
	const error = problem?.about === about ? problem.text : "";
	const setError = (text: string) => setProblem({ about, text });
	const set =
		<K extends keyof CheckFormState>(key: K) =>
		(value: CheckFormState[K]) =>
			onChange({ ...form, [key]: value });
	const field = (id: string, label: string, child: ReactNode) => (
		<div className="space-y-1.5">
			<Label htmlFor={id}>{label}</Label>
			{child}
		</div>
	);
	const select = (
		id: string,
		value: string,
		onSelect: (v: string) => void,
		options: [string, string][],
	) => (
		<select
			id={id}
			className="routine-select w-full"
			value={value}
			onChange={(event) => onSelect(event.target.value)}
		>
			{options.map(([v, label]) => (
				<option key={v} value={v}>
					{label}
				</option>
			))}
		</select>
	);
	const previewPrerequisite = providers
		? customCheckPrerequisite(
				{
					match: {
						...(form.driver && { driver: form.driver as Driver }),
						...(form.providerId && { providerId: form.providerId }),
						...(form.kind && {
							kind: form.kind as CustomCheck["match"]["kind"],
						}),
					},
				},
				providers,
			)
		: undefined;
	return (
		<form
			id="custom-check-form"
			className="hub-card space-y-4"
			aria-labelledby="custom-check-form-heading"
			onSubmit={async (event) => {
				event.preventDefault();
				if (model.busy) return;
				if (
					!form.title.trim() ||
					!form.value.trim() ||
					(form.field === "label" && !form.label.trim())
				) {
					setError("Add a name, a value and, for label rules, a label key.");
					return;
				}
				if (
					(form.op === "above" || form.op === "below") &&
					!Number.isFinite(Number.parseFloat(form.value.trim()))
				) {
					setError("Numeric comparisons (above/below) need a number.");
					return;
				}
				setError("");
				const ok = await model.send(
					{
						action: "save-check",
						...(editing && { id: editing.id }),
						check: {
							title: form.title.trim(),
							severity: form.severity,
							enabled: form.enabled,
							match: {
								...(form.driver && { driver: form.driver }),
								...(form.providerId && { providerId: form.providerId }),
								...(form.kind && { kind: form.kind }),
								...(form.name.trim() && { name: form.name.trim() }),
							},
							when: {
								field: form.field,
								...(form.field === "label" && { label: form.label.trim() }),
								op: form.op,
								value: form.value.trim(),
							},
						},
					},
					editing
						? `${form.title.trim()} updated.`
						: "Custom check saved. Run it now or wait for the next pass.",
				);
				if (ok) onSaved();
			}}
		>
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div>
					<h3 id="custom-check-form-heading" className="hub-heading">
						{editing ? `Edit check: ${editing.title}` : "New custom check"}
					</h3>
					<p className="hub-caption">
						Match items in your saved connection readings and raise a finding
						when the rule holds. Example: containers whose status is not
						"running", or Home Assistant scenes whose status is not "available".
					</p>
				</div>
				{editing && (
					<Button
						type="button"
						variant="outline"
						className="h-11"
						onClick={() => {
							onCancelEdit();
						}}
					>
						Cancel edit
					</Button>
				)}
			</div>
			<div className="routine-grid">
				{field(
					"check-title",
					"Name",
					<Input
						ref={titleInputRef}
						autoComplete="off"
						id="check-title"
						className="h-11"
						required
						maxLength={80}
						value={form.title}
						onChange={(e) => set("title")(e.target.value)}
						placeholder="Container stopped"
					/>,
				)}
				{field(
					"check-severity",
					"Severity",
					select(
						"check-severity",
						form.severity,
						(value) => set("severity")(value as Severity),
						severities.map((s) => [s, s[0].toUpperCase() + s.slice(1)]),
					),
				)}
				{field(
					"check-driver",
					"Connection type",
					select(
						"check-driver",
						form.driver,
						(value) => onChange({ ...form, driver: value, providerId: "" }),
						[
							["", "Any connection"],
							...drivers.map((d): [string, string] => [d, driverLabels[d]]),
						],
					),
				)}
				{providers &&
					providers.length > 0 &&
					field(
						"check-provider",
						"Specific connection (optional)",
						select("check-provider", form.providerId, set("providerId"), [
							["", "Any matching connection"],
							...providers
								.filter((p) => !form.driver || p.driver === form.driver)
								.map((p): [string, string] => [
									p.id,
									`${p.name} (${driverLabels[p.driver]})`,
								]),
						]),
					)}
				{field(
					"check-kind",
					"Item kind",
					select("check-kind", form.kind, set("kind"), [
						["", "Any item"],
						...readingKinds.map((k): [string, string] => [k, k]),
					]),
				)}
				{field(
					"check-name",
					"Name contains (optional)",
					<Input
						autoComplete="off"
						id="check-name"
						className="h-11"
						maxLength={80}
						value={form.name}
						onChange={(e) => set("name")(e.target.value)}
						placeholder="plex"
					/>,
				)}
				{field(
					"check-field",
					"Field",
					select(
						"check-field",
						form.field,
						(value) => set("field")(value as CustomCheck["when"]["field"]),
						[
							["status", "Status"],
							["detail", "Detail"],
							["progress", "Progress %"],
							["label", "Label"],
						],
					),
				)}
				{form.field === "label" &&
					field(
						"check-label",
						"Label key",
						<Input
							autoComplete="off"
							id="check-label"
							className="h-11"
							required
							maxLength={40}
							value={form.label}
							onChange={(e) => set("label")(e.target.value)}
							placeholder="type"
						/>,
					)}
				{field(
					"check-op",
					"Rule",
					select(
						"check-op",
						form.op,
						(value) => set("op")(value as CustomCheck["when"]["op"]),
						checkOps.map((op) => [op, op.replace("-", " ")]),
					),
				)}
				{field(
					"check-value",
					"Value",
					<Input
						autoComplete="off"
						id="check-value"
						className="h-11"
						required
						maxLength={80}
						value={form.value}
						onChange={(e) => set("value")(e.target.value)}
						placeholder="running"
					/>,
				)}
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<Switch
					id="check-enabled"
					aria-label="Enable custom check"
					checked={form.enabled}
					onCheckedChange={(checked) => set("enabled")(checked)}
				/>
				<Label htmlFor="check-enabled">
					{form.enabled
						? "Enabled (runs on schedule and on demand)"
						: "Disabled (saved without running)"}
				</Label>
			</div>
			{previewPrerequisite && !previewPrerequisite.available && (
				<PrerequisiteNotice
					prerequisite={previewPrerequisite}
					manage
					onOpenConnections={onOpenConnections}
				/>
			)}
			{error && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{error}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					type="submit"
					className="h-11"
					disabled={model.busy}
					aria-busy={model.busy || undefined}
				>
					{model.busy ? "Saving…" : editing ? "Save changes" : "Save check"}
				</Button>
				{editing && (
					<Button
						type="button"
						variant="outline"
						className="h-11"
						onClick={() => {
							onCancelEdit();
						}}
					>
						Cancel
					</Button>
				)}
			</div>
		</form>
	);
}

function RunHistory({
	runs,
	routines,
	sample,
}: {
	runs: readonly RunRow[];
	routines: readonly RoutineRow[];
	sample: boolean;
}) {
	const [filter, setFilter] = useState<RunFilter>("all");
	const filtered = runs.filter((run) => {
		if (filter === "findings")
			return run.found > 0 || run.opened > 0 || run.resolved > 0;
		if (filter === "manual") return run.trigger === "manual";
		if (filter === "failed") return run.ok === false;
		return true;
	});
	const filters: [RunFilter, string][] = [
		["all", `All (${runs.length})`],
		[
			"findings",
			`With findings (${runs.filter((r) => r.found > 0 || r.opened > 0 || r.resolved > 0).length})`,
		],
		["manual", `Manual (${runs.filter((r) => r.trigger === "manual").length})`],
		["failed", `Failed (${runs.filter((r) => r.ok === false).length})`],
	];
	return (
		<section className="hub-card space-y-3" aria-labelledby="run-history">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h2 id="run-history" className="hub-heading">
						Run history
					</h2>
					<p className="hub-caption">
						{sample
							? "Sample execution log derived from example data only."
							: "Runs that opened or resolved findings, plus every manual and agent run."}
					</p>
				</div>
				{runs.length > 0 && (
					<fieldset className="routine-filter-bar border-0 p-0">
						<legend className="sr-only">Filter run history</legend>
						{filters.map(([id, label]) => (
							<button
								key={id}
								type="button"
								className="routine-filter-chip"
								aria-pressed={filter === id}
								onClick={() => setFilter(id)}
							>
								{label}
							</button>
						))}
					</fieldset>
				)}
			</div>
			{runs.length === 0 ? (
				<p className="hub-caption">
					No routine runs recorded yet. Runs appear here when a routine opens or
					resolves findings, or when an administrator runs a check manually.
				</p>
			) : filtered.length === 0 ? (
				<p className="hub-caption">
					No recorded runs match the selected filter.
				</p>
			) : (
				<ul className="divide-y divide-(--border)">
					{filtered.slice(0, 20).map((run) => {
						const title =
							routines.find((r) => r.id === run.routine)?.title ??
							(run.routine === "custom" ? "Custom checks" : run.routine);
						const outcome =
							run.ok === false
								? { label: "Failed", tone: "critical" as const }
								: run.opened > 0
									? { label: `${run.opened} opened`, tone: "warn" as const }
									: run.resolved > 0
										? {
												label: `${run.resolved} resolved`,
												tone: "ok" as const,
											}
										: { label: "Clear", tone: "ok" as const };
						return (
							<li key={run.id} className="routine-row">
								<div className="min-w-0 flex-1 space-y-0.5">
									<p className="font-medium">
										{title}{" "}
										<span className={badgeClass(outcome.tone)}>
											{outcome.label}
										</span>
									</p>
									<p className="hub-caption">
										{run.trigger} ·{" "}
										<time dateTime={run.startedAt}>
											{relativeTime(run.startedAt)}
										</time>
										{run.durationMs !== undefined
											? ` · ${run.durationMs} ms`
											: ""}
									</p>
								</div>
								<p className="hub-caption shrink-0">
									{run.opened} new · {run.resolved} resolved · {run.found} open
								</p>
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}

/** Routines, cadence, custom checks, prerequisites, and run history. */
export function Routines({
	model,
	sample,
	onSample,
	providers,
	onOpenConnections,
}: {
	model: Model;
	sample: boolean;
	onSample: (show: boolean) => void;
	providers?: readonly Provider[];
	onOpenConnections?: () => void;
}) {
	const data = model.data;
	const manage = !!data?.canManage && !sample;
	const [editingId, setEditingId] = useState<string | null>(null);
	/** What was typed and not saved yet: by check, and under "" for a new one. */
	const [drafts, setDrafts] = useState<Record<string, CheckFormState>>({});
	const titleInputRef = useRef<HTMLInputElement | null>(null);

	const builtinRows = (data?.routines ?? []).filter(
		(routine) => routine.id !== "custom",
	);
	const customSchedule = (data?.routines ?? []).find(
		(routine) => routine.id === "custom",
	);
	const checks = data?.checks ?? [];
	const allFindings = data?.briefing?.findings ?? [];
	const editingCheck = editingId
		? checks.find((check) => check.id === editingId)
		: undefined;
	const formKey = editingCheck?.id ?? "";
	const form =
		drafts[formKey] ?? (editingCheck ? checkToForm(editingCheck) : emptyCheck);
	const dropDraft = (key: string) =>
		setDrafts(({ [key]: _dropped, ...kept }) => kept);
	function leaveForm() {
		dropDraft(formKey);
		setEditingId(null);
	}
	const runnableCustomChecks = checks.filter(
		(check) => check.enabled && check.prerequisite?.available !== false,
	);

	function startNewCheck() {
		setEditingId(null);
		titleInputRef.current?.focus();
	}

	function startEditCheck(check: CustomCheckRow) {
		setEditingId(check.id);
		setTimeout(() => {
			titleInputRef.current?.scrollIntoView({ block: "center" });
			titleInputRef.current?.focus();
		}, 0);
	}

	return (
		<div className="max-w-5xl space-y-5">
			<header className="space-y-3">
				<p className="max-w-2xl text-sm text-(--ancharr-secondary)">
					Built-in checks run on a schedule over saved readings and your
					inventory. The device check and the network scan also look at your
					network, only inside the ranges you allowed in setup. Hub AI and MCP
					agents read their findings. A check that needs a connection says so,
					and does not run without it.
				</p>
				{manage && data && (
					<PageActions>
						<HeaderAction
							disabled={model.busy}
							aria-busy={model.busy || undefined}
							onClick={() =>
								model.send(
									{ action: "run" },
									"Routines ran. The briefing is up to date.",
								)
							}
							icon={<Play aria-hidden />}
							label={model.busy ? "Running…" : "Run all now"}
						/>
						<HeaderAction
							variant="default"
							icon={<AddIcon of={Workflow} />}
							label="New custom check"
							onClick={startNewCheck}
						/>
					</PageActions>
				)}
				{data && (
					<dl className="routine-summary" aria-label="Routines summary">
						<div className="routine-stat">
							<dt className="hub-caption">Built-in routines</dt>
							<dd>
								<strong>
									{builtinRows.filter((r) => r.enabled).length} /{" "}
									{builtinRows.length}
								</strong>{" "}
								<span className="hub-caption">active</span>
							</dd>
						</div>
						<div className="routine-stat">
							<dt className="hub-caption">Custom checks</dt>
							<dd>
								<strong>{checks.length}</strong>{" "}
								<span className="hub-caption">
									({checks.filter((c) => c.enabled).length} enabled)
								</span>
							</dd>
						</div>
						<div className="routine-stat">
							<dt className="hub-caption">Open findings</dt>
							<dd>
								<strong>{allFindings.length}</strong>{" "}
								<span className="hub-caption">
									{allFindings.length === 0 ? "all clear" : "open"}
								</span>
							</dd>
						</div>
						<div className="routine-stat">
							<dt className="hub-caption">Last run</dt>
							<dd>
								<strong>
									{relativeTime(data.briefing?.lastRunAt ?? null)}
								</strong>
							</dd>
						</div>
					</dl>
				)}
			</header>

			{sample && (
				<section
					className="hub-card flex flex-wrap items-center justify-between gap-3"
					aria-label="Sample routines notice"
				>
					<div className="min-w-0 flex-1 space-y-1">
						<p className="font-medium">
							Sample mode{" "}
							<span className={badgeClass("sample")}>Sample data only</span>
						</p>
						<p className="hub-caption">
							These routines, example custom checks, and run records use labeled
							fake data only. No live integrations or private hub settings are
							read or changed.
						</p>
					</div>
					<Button
						variant="outline"
						className="h-11"
						onClick={() => onSample(false)}
					>
						Return to my hub
					</Button>
				</section>
			)}

			{!sample && data && !data.canManage && (
				<section className="hub-card space-y-1" aria-label="Permission level">
					<p className="font-medium">
						Read-only access{" "}
						<span className={badgeClass("muted")}>Member view</span>
					</p>
					<p className="hub-caption">
						Members can inspect built-in routines, custom checks, findings, and
						run history. Only administrators can change schedules, run checks,
						or create, edit, and delete custom rules.
					</p>
				</section>
			)}

			{!sample && (
				<OfflineReadOnlyNotice message="Routine schedules, custom checks, and manual runs are disabled while offline." />
			)}

			{/* Always mounted so screen readers announce feedback when it changes. */}
			<output
				className={
					model.notice ? "block text-sm text-(--ancharr-warning)" : "sr-only"
				}
			>
				{model.notice}
			</output>

			{!data ? (
				model.failed ? (
					<section className="hub-card space-y-3" role="alert">
						<h2 className="hub-heading">Routines could not load</h2>
						<p className="hub-caption">
							Check your connection and try again. Private routines stay hidden
							until the hub responds.
						</p>
						{model.retry && (
							<Button
								variant="outline"
								className="h-11"
								disabled={model.retrying}
								aria-busy={model.retrying || undefined}
								onClick={() => model.retry?.()}
							>
								<RefreshCw aria-hidden="true" className="size-4" />
								{model.retrying ? "Retrying…" : "Retry"}
							</Button>
						)}
					</section>
				) : (
					<section className="hub-card space-y-2" aria-busy="true">
						<h2 className="hub-heading">Loading routines…</h2>
						<p className="hub-caption">
							Fetching built-in routines, custom checks, findings, and run
							history.
						</p>
					</section>
				)
			) : (
				<>
					<section className="space-y-3" aria-labelledby="routine-list">
						<div className="flex flex-wrap items-end justify-between gap-2">
							<div>
								<h2 id="routine-list" className="hub-heading">
									Built-in routines
								</h2>
								<p className="hub-caption">
									They need no AI provider or smart-home hub.
								</p>
							</div>
						</div>
						{builtinRows.length === 0 ? (
							<div className="hub-card">
								<p className="hub-caption">
									No built-in routines are available in this workspace.
								</p>
							</div>
						) : (
							<div className="routine-card-grid">
								{builtinRows.map((routine) => {
									const status = routineStatusBadge(routine);
									const routineFindings = allFindings.filter(
										(item) => item.routine === routine.id,
									);
									const blocked =
										routine.prerequisite !== undefined &&
										!routine.prerequisite.available;
									const canRunRoutine =
										manage && routine.enabled && !blocked && !model.busy;
									const titleId = `routine-title-${routine.id}`;
									return (
										<article
											key={routine.id}
											className="routine-card"
											data-routine-id={routine.id}
											data-disabled={!routine.enabled ? "true" : undefined}
											aria-labelledby={titleId}
										>
											<div className="routine-card-header">
												<div className="min-w-0 flex-1">
													<h3 id={titleId} className="font-semibold">
														{routine.title}
													</h3>
													<div className="routine-card-tags">
														{routine.category && (
															<span className={badgeClass("muted")}>
																{categoryLabels[routine.category] ??
																	routine.category}
															</span>
														)}
														{sample && (
															<span className={badgeClass("sample")}>
																Sample
															</span>
														)}
													</div>
												</div>
												<span className={badgeClass(status.tone)}>
													{status.label}
												</span>
											</div>

											{routine.description && (
												<p className="hub-caption">{routine.description}</p>
											)}

											{routine.prerequisite && (
												<PrerequisiteNotice
													prerequisite={routine.prerequisite}
													manage={manage}
													onOpenConnections={onOpenConnections}
												/>
											)}

											<dl className="routine-meta">
												<div>
													<dt>Schedule</dt>
													<dd>{cadenceLabel(routine.intervalMinutes)}</dd>
												</div>
												<div>
													<dt>Last run</dt>
													<dd>
														{routine.lastRunAt ? (
															<time dateTime={routine.lastRunAt}>
																{relativeTime(routine.lastRunAt)}
															</time>
														) : (
															"Not yet"
														)}
													</dd>
												</div>
												<div>
													<dt>Findings</dt>
													<dd>{routine.open} open</dd>
												</div>
											</dl>

											{routine.enabled && routine.failed && (
												<p className="text-sm text-(--ancharr-warning)">
													{routine.title} could not finish. Ancharr tries again
													at its next time.
												</p>
											)}

											<FindingsList
												findings={routineFindings}
												manage={manage}
												busy={model.busy}
												onAcknowledge={(finding) =>
													void model.send(
														{
															action: "acknowledge",
															fingerprints: [finding.fingerprint],
														},
														`Acknowledged ${finding.title}.`,
													)
												}
											/>

											<div className="routine-card-footer">
												{manage ? (
													<>
														<div className="routine-controls">
															<select
																aria-label={`${routine.title} schedule`}
																className="routine-select"
																value={routine.intervalMinutes}
																disabled={model.busy}
																onChange={(event) =>
																	model.send(
																		{
																			action: "configure",
																			id: routine.id,
																			intervalMinutes: Number(
																				event.target.value,
																			),
																		},
																		`${routine.title} schedule updated.`,
																	)
																}
															>
																{intervals.map(([value, label]) => (
																	<option key={value} value={value}>
																		{label}
																	</option>
																))}
															</select>
															<Switch
																aria-label={`${routine.title} ${routine.enabled ? "on" : "off"}`}
																checked={routine.enabled}
																disabled={model.busy}
																onCheckedChange={(enabled) =>
																	model.send(
																		{
																			action: "configure",
																			id: routine.id,
																			enabled,
																		},
																		`${routine.title} turned ${enabled ? "on" : "off"}.`,
																	)
																}
															/>
														</div>
														<Button
															variant="outline"
															size="sm"
															className="h-11"
															disabled={!canRunRoutine}
															aria-label={`Run ${routine.title}`}
															title={
																!routine.enabled
																	? "Turn on this routine before running it"
																	: blocked
																		? routine.prerequisite?.detail
																		: undefined
															}
															onClick={() =>
																model.send(
																	{ action: "run", ids: [routine.id] },
																	`${routine.title} ran.`,
																)
															}
														>
															<Play aria-hidden="true" className="size-4" />
															Run
														</Button>
													</>
												) : (
													<p className="hub-caption">
														{routine.enabled
															? cadenceLabel(routine.intervalMinutes)
															: "Turned off"}
													</p>
												)}
											</div>
										</article>
									);
								})}
							</div>
						)}
					</section>

					<section className="space-y-3" aria-labelledby="custom-checks">
						<div className="flex flex-wrap items-end justify-between gap-3">
							<div>
								<h2 id="custom-checks" className="hub-heading">
									Custom reading checks
								</h2>
								<p className="hub-caption">
									Rules your administrators add for saved readings from your
									connections. A check does not run while the connection it
									needs is missing.
								</p>
							</div>
							{customSchedule && (
								<div className="routine-controls">
									{manage ? (
										<>
											<select
												aria-label="How often custom checks run"
												className="routine-select"
												value={customSchedule.intervalMinutes}
												disabled={model.busy}
												onChange={(event) =>
													model.send(
														{
															action: "configure",
															id: "custom",
															intervalMinutes: Number(event.target.value),
														},
														"Custom checks schedule updated.",
													)
												}
											>
												{intervals.map(([value, label]) => (
													<option key={value} value={value}>
														{label}
													</option>
												))}
											</select>
											<Switch
												aria-label={`Custom checks schedule ${customSchedule.enabled ? "on" : "off"}`}
												checked={customSchedule.enabled}
												disabled={model.busy}
												onCheckedChange={(enabled) =>
													model.send(
														{ action: "configure", id: "custom", enabled },
														`Custom checks turned ${enabled ? "on" : "off"}.`,
													)
												}
											/>
											<Button
												variant="outline"
												className="h-11"
												disabled={
													model.busy ||
													!customSchedule.enabled ||
													runnableCustomChecks.length === 0
												}
												onClick={() =>
													model.send(
														{ action: "run", ids: ["custom"] },
														"Custom checks ran.",
													)
												}
											>
												<Play aria-hidden="true" className="size-4" />
												Run custom checks
											</Button>
										</>
									) : (
										<p className="hub-caption">
											{customSchedule.enabled
												? `Schedule: ${cadenceLabel(customSchedule.intervalMinutes)}`
												: "Schedule off"}
										</p>
									)}
								</div>
							)}
						</div>

						{checks.length ? (
							<div className="routine-card-grid">
								{checks.map((check) => {
									const checkFindings = allFindings.filter((item) =>
										item.fingerprint.startsWith(`custom:${check.id}:`),
									);
									const openCount = check.open ?? checkFindings.length;
									const status = checkStatusBadge(check, openCount);
									const blocked =
										check.prerequisite !== undefined &&
										!check.prerequisite.available;
									const canRunCheck =
										manage && check.enabled && !blocked && !model.busy;
									const checkTitleId = `custom-check-title-${check.id}`;
									return (
										<article
											key={check.id}
											className="routine-card"
											data-check-id={check.id}
											data-disabled={!check.enabled ? "true" : undefined}
											aria-labelledby={checkTitleId}
										>
											<div className="routine-card-header">
												<div className="min-w-0 flex-1">
													<h3 id={checkTitleId} className="font-semibold">
														{check.title}
													</h3>
													<div className="routine-card-tags">
														<span
															className={badgeClass(
																check.severity === "critical"
																	? "critical"
																	: check.severity === "warning"
																		? "warn"
																		: "muted",
															)}
														>
															{check.severity}
														</span>
														<span className={badgeClass("muted")}>Custom</span>
														{(sample || check.sample) && (
															<span className={badgeClass("sample")}>
																Sample
															</span>
														)}
													</div>
												</div>
												<span className={badgeClass(status.tone)}>
													{status.label}
												</span>
											</div>

											<p className="hub-caption">
												{checkScopeSummary(check, providers)} ·{" "}
												{describeCheck(check)}
											</p>

											{check.prerequisite && (
												<PrerequisiteNotice
													prerequisite={check.prerequisite}
													manage={manage}
													onOpenConnections={onOpenConnections}
												/>
											)}

											<dl className="routine-meta">
												<div>
													<dt>State</dt>
													<dd>{check.enabled ? "Enabled" : "Disabled"}</dd>
												</div>
												<div>
													<dt>Last pass</dt>
													<dd>
														{customSchedule?.lastRunAt ? (
															<time dateTime={customSchedule.lastRunAt}>
																{relativeTime(customSchedule.lastRunAt)}
															</time>
														) : (
															"Not yet"
														)}
													</dd>
												</div>
												<div>
													<dt>Findings</dt>
													<dd>{openCount} open</dd>
												</div>
											</dl>

											<FindingsList
												findings={checkFindings}
												manage={manage}
												busy={model.busy}
												onAcknowledge={(finding) =>
													void model.send(
														{
															action: "acknowledge",
															fingerprints: [finding.fingerprint],
														},
														`Acknowledged ${finding.title}.`,
													)
												}
											/>

											<div className="routine-card-footer">
												{manage ? (
													<>
														<div className="routine-controls">
															<Switch
																aria-label={`${check.title} ${check.enabled ? "on" : "off"}`}
																checked={check.enabled}
																disabled={model.busy}
																onCheckedChange={(enabled) =>
																	model.send(
																		{
																			action: "set-check-enabled",
																			id: check.id,
																			enabled,
																		},
																		`${check.title} turned ${enabled ? "on" : "off"}.`,
																	)
																}
															/>
															<Button
																variant="outline"
																size="sm"
																className="h-11"
																disabled={!canRunCheck}
																aria-label={`Run ${check.title}`}
																title={
																	!check.enabled
																		? "Enable this check before running it"
																		: blocked
																			? check.prerequisite?.detail
																			: undefined
																}
																onClick={() =>
																	model.send(
																		{ action: "run-check", id: check.id },
																		`${check.title} ran.`,
																	)
																}
															>
																<Play aria-hidden="true" className="size-4" />
																Run
															</Button>
														</div>
														<div className="routine-controls">
															<Button
																variant="outline"
																size="sm"
																className="h-11"
																disabled={model.busy}
																aria-label={`Edit ${check.title}`}
																onClick={() => startEditCheck(check)}
															>
																<Pencil aria-hidden="true" className="size-4" />
																Edit
															</Button>
															<Button
																variant="ghost"
																className="size-11"
																disabled={model.busy}
																aria-label={`Delete ${check.title}`}
																onClick={async () => {
																	const ok = await model.send(
																		{ action: "delete-check", id: check.id },
																		`${check.title} deleted.`,
																	);
																	if (!ok) return;
																	dropDraft(check.id);
																	if (editingId === check.id)
																		setEditingId(null);
																}}
															>
																<Trash2 aria-hidden="true" />
															</Button>
														</div>
													</>
												) : (
													<p className="hub-caption">
														{sample
															? "Read-only sample check"
															: check.enabled
																? "Enabled · Admin manages"
																: "Disabled · Admin manages"}
													</p>
												)}
											</div>
										</article>
									);
								})}
							</div>
						) : (
							<div className="hub-card">
								<p className="hub-caption">
									No custom checks yet.{" "}
									{manage
										? "Create one below to monitor specific containers, drives, downloads, or Home Assistant rooms and scenes."
										: "An administrator can add custom reading checks."}
								</p>
							</div>
						)}

						{manage && (
							<CheckBuilder
								model={model}
								editing={editingCheck}
								form={form}
								onChange={(next) =>
									setDrafts((kept) => ({ ...kept, [formKey]: next }))
								}
								onCancelEdit={leaveForm}
								onSaved={leaveForm}
								providers={providers}
								onOpenConnections={onOpenConnections}
								titleInputRef={titleInputRef}
							/>
						)}
					</section>

					<RunHistory
						runs={data.runs}
						routines={data.routines}
						sample={sample}
					/>

					{manage && <AlwaysOn model={model} />}
					{manage && (
						<RemovedDevices
							devices={data.removed ?? []}
							busy={model.busy}
							onRecordAgain={({ hostId, name }) =>
								void model.send(
									{ action: "curator-record-again", hostId },
									`${name} is recorded again once Ancharr sees it.`,
								)
							}
						/>
					)}
					{manage && <TokenLimit model={model} />}
				</>
			)}
		</div>
	);
}
