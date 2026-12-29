import { Trash2 } from "lucide-react";
import { useState } from "react";
import { driverLabels, drivers } from "#/lib/adapters/providers";
import {
	maxDailyTokens,
	type RemovedView,
	type WatchMode,
	watchModes,
} from "#/lib/curator/types";
import {
	type CustomCheck,
	checkOps,
	describeCheck,
	readingKinds,
	type Severity,
	severities,
} from "#/lib/routines/catalog";
import { relativeTime } from "./briefing";
import { Checkups } from "./checkups";
import { OfflineReadOnlyNotice } from "./offline-notice";
import type { useRoutines } from "./routines";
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

const emptyCheck = {
	title: "",
	severity: "warning" as Severity,
	driver: "",
	kind: "",
	name: "",
	field: "status" as CustomCheck["when"]["field"],
	label: "",
	op: "not-equals" as CustomCheck["when"]["op"],
	value: "",
};

const watchLabels: Record<WatchMode, string> = {
	auto: "Automatic",
	yes: "Yes",
	no: "No",
};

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
	const tokens = model.data?.briefing.changes?.tokens;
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

function CheckBuilder({ model }: { model: Model }) {
	const [form, setForm] = useState(emptyCheck);
	const [error, setError] = useState("");
	const set = (key: keyof typeof emptyCheck) => (value: string) =>
		setForm((prev) => ({ ...prev, [key]: value }));
	const field = (id: string, label: string, child: React.ReactNode) => (
		<div className="space-y-1.5">
			<Label htmlFor={id}>{label}</Label>
			{child}
		</div>
	);
	const select = (
		id: string,
		value: string,
		onChange: (v: string) => void,
		options: [string, string][],
	) => (
		<select
			id={id}
			className="routine-select"
			value={value}
			onChange={(event) => onChange(event.target.value)}
		>
			{options.map(([v, label]) => (
				<option key={v} value={v}>
					{label}
				</option>
			))}
		</select>
	);
	return (
		<form
			className="hub-card space-y-4"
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
				setError("");
				const ok = await model.send(
					{
						action: "save-check",
						check: {
							title: form.title.trim(),
							severity: form.severity,
							enabled: true,
							match: {
								...(form.driver && { driver: form.driver }),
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
					"Custom check saved. It runs with the next pass.",
				);
				if (ok) setForm(emptyCheck);
			}}
		>
			<div>
				<h2 className="hub-heading">New custom check</h2>
				<p className="hub-caption">
					Match items in your saved connection readings and raise a finding when
					the rule holds. Example: containers whose status is not "running".
				</p>
			</div>
			<div className="routine-grid">
				{field(
					"check-title",
					"Name",
					<Input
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
						set("severity"),
						severities.map((s) => [s, s[0].toUpperCase() + s.slice(1)]),
					),
				)}
				{field(
					"check-driver",
					"Connection type",
					select("check-driver", form.driver, set("driver"), [
						["", "Any connection"],
						...drivers.map((d): [string, string] => [d, driverLabels[d]]),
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
					select("check-field", form.field, set("field"), [
						["status", "Status"],
						["detail", "Detail"],
						["progress", "Progress %"],
						["label", "Label"],
					]),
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
						set("op"),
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
			{error && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{error}
				</p>
			)}
			<Button
				type="submit"
				className="h-11"
				disabled={model.busy}
				aria-busy={model.busy || undefined}
			>
				{model.busy ? "Saving…" : "Save check"}
			</Button>
		</form>
	);
}

/** Routines, cadence, custom checks and run history. */
export function Routines({
	model,
	sample,
	onSample,
}: {
	model: Model;
	sample: boolean;
	onSample: (show: boolean) => void;
}) {
	const data = model.data;
	const manage = !!data?.canManage && !sample;
	return (
		<div className="max-w-4xl space-y-5">
			<header>
				<p className="text-sm text-(--ancharr-secondary)">
					Built-in checks run on a cadence over saved readings and your
					inventory. The device check and the network scan also look at your
					network, only inside the ranges you allowed in setup. Hub AI and MCP
					agents read their findings.
				</p>
			</header>
			{sample && (
				<section className="hub-card flex flex-wrap items-center justify-between gap-3">
					<p className="hub-caption">
						Sample routines run over example records only. Settings and custom
						checks live in your private hub.
					</p>
					<Button
						variant="outline"
						className="h-11"
						onClick={() => onSample(false)}
					>
						Return to my hub
					</Button>
				</section>
			)}
			{!sample && (
				<OfflineReadOnlyNotice message="Routine schedules, custom checks, and manual runs are disabled while offline." />
			)}
			{/* Always there, so that screen readers announce the text when it comes. */}
			<output
				className={
					model.notice ? "block text-sm text-(--ancharr-warning)" : "sr-only"
				}
			>
				{model.notice}
			</output>
			{!data ? (
				<section className="hub-card" aria-busy={!model.failed}>
					<p className="hub-caption">
						{model.failed
							? "Routines could not load. Refresh to try again."
							: "Loading routines…"}
					</p>
				</section>
			) : (
				<>
					{!sample && <Checkups model={model} manage={manage} />}
					<section className="hub-card" aria-labelledby="routine-list">
						<h2 id="routine-list" className="hub-heading">
							Built-in routines
						</h2>
						<ul className="divide-y divide-(--border)">
							{data.routines.map((routine) => (
								<li key={routine.id} className="routine-row">
									<div className="min-w-0 flex-1">
										<p className="font-medium">
											{routine.title}
											{routine.open > 0 && (
												<span className="routine-badge">
													{routine.open} open
												</span>
											)}
										</p>
										<p className="hub-caption">{routine.description}</p>
										<p className="hub-caption">
											Last run {relativeTime(routine.lastRunAt)}
										</p>
										{routine.enabled && routine.failed && (
											<p className="text-sm text-(--ancharr-warning)">
												{routine.title} could not finish. Ancharr tries again at
												its next time.
											</p>
										)}
									</div>
									{manage ? (
										<div className="routine-controls">
											<select
												aria-label={`${routine.title} cadence`}
												className="routine-select"
												value={routine.intervalMinutes}
												onChange={(event) =>
													model.send(
														{
															action: "configure",
															id: routine.id,
															intervalMinutes: Number(event.target.value),
														},
														`${routine.title} cadence updated.`,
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
														{ action: "configure", id: routine.id, enabled },
														`${routine.title} turned ${enabled ? "on" : "off"}.`,
													)
												}
											/>
										</div>
									) : (
										<p className="hub-caption shrink-0">
											{routine.enabled
												? (intervals.find(
														([v]) => v === routine.intervalMinutes,
													)?.[1] ?? `Every ${routine.intervalMinutes} min`)
												: "Off"}
										</p>
									)}
								</li>
							))}
						</ul>
						{manage && (
							<Button
								variant="outline"
								className="mt-3 h-11"
								disabled={model.busy}
								aria-busy={model.busy || undefined}
								onClick={() =>
									model.send(
										{ action: "run" },
										"Routines ran. The briefing is up to date.",
									)
								}
							>
								{model.busy ? "Running…" : "Run all now"}
							</Button>
						)}
					</section>
					<section
						className="hub-card space-y-3"
						aria-labelledby="custom-checks"
					>
						<h2 id="custom-checks" className="hub-heading">
							Custom checks
						</h2>
						{data.checks.length ? (
							<ul className="divide-y divide-(--border)">
								{data.checks.map((check) => (
									<li key={check.id} className="routine-row">
										<div className="min-w-0 flex-1">
											<p className="font-medium">{check.title}</p>
											<p className="hub-caption">
												{[
													check.match.driver &&
														driverLabels[check.match.driver],
													check.match.kind,
													check.match.name &&
														`name contains "${check.match.name}"`,
												]
													.filter(Boolean)
													.join(" · ") || "Any item"}{" "}
												· {describeCheck(check)} · {check.severity}
											</p>
										</div>
										{manage && (
											<Button
												variant="ghost"
												className="size-11"
												disabled={model.busy}
												aria-label={`Delete ${check.title}`}
												onClick={() =>
													model.send(
														{ action: "delete-check", id: check.id },
														`${check.title} deleted.`,
													)
												}
											>
												<Trash2 aria-hidden />
											</Button>
										)}
									</li>
								))}
							</ul>
						) : (
							<p className="hub-caption">
								No custom checks yet.{" "}
								{manage
									? "Add one below, or ask Hub AI to add one. You can undo what it adds."
									: "An administrator can add them."}
							</p>
						)}
					</section>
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
					{manage && <CheckBuilder model={model} />}
					{data.runs.length > 0 && (
						<section className="hub-card" aria-labelledby="run-history">
							<h2 id="run-history" className="hub-heading">
								Recent changes
							</h2>
							<p className="hub-caption">
								Runs that opened or resolved findings, plus every manual and
								agent run.
							</p>
							<ul className="mt-2 divide-y divide-(--border)">
								{data.runs.slice(0, 15).map((run) => (
									<li key={run.id} className="routine-row">
										<p className="min-w-0 flex-1">
											{data.routines.find((r) => r.id === run.routine)?.title ??
												run.routine}
											<span className="hub-caption block">
												{run.trigger} · {relativeTime(run.startedAt)}
											</span>
										</p>
										<p className="hub-caption shrink-0">
											{run.opened} new · {run.resolved} resolved · {run.found}{" "}
											open
										</p>
									</li>
								))}
							</ul>
						</section>
					)}
				</>
			)}
		</div>
	);
}
