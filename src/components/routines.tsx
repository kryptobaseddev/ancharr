import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { driverLabels, drivers } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { sessionRequest } from "#/lib/owner-request";
import {
	builtinRoutines,
	type CustomCheck,
	checkOps,
	composeBriefing,
	describeCheck,
	evaluateAll,
	readingKinds,
	type Severity,
	severities,
} from "#/lib/routines/catalog";
import { sampleProviders } from "#/lib/routines/sample";
import { type BriefingView, relativeTime } from "./briefing";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Switch } from "./ui/switch";

export interface RoutineRow {
	id: string;
	title: string;
	description: string;
	category: string;
	enabled: boolean;
	intervalMinutes: number;
	defaultIntervalMinutes: number;
	lastRunAt: string | null;
	nextAt: string | null;
	open: number;
}

export interface RunRow {
	id: number;
	routine: string;
	trigger: string;
	startedAt: string;
	found: number;
	opened: number;
	resolved: number;
}

export interface RoutinesData {
	briefing: BriefingView;
	routines: RoutineRow[];
	checks: CustomCheck[];
	runs: RunRow[];
	canManage: boolean;
}

export const routinesQueryRoot = ["routines"] as const;
/** Exact private routines cache key for one account. */
export const routinesQueryKey = (userId: string) =>
	[...routinesQueryRoot, userId] as const;

/** Load private routines with Query cancellation and scoped unauthorized handling. */
export async function requestRoutines(
	signal: AbortSignal,
	onUnauthorized: () => void,
): Promise<RoutinesData> {
	try {
		return await sessionRequest<RoutinesData>(
			"/api/routines",
			undefined,
			signal,
		);
	} catch (error) {
		if (error instanceof Response && error.status === 401 && !signal.aborted)
			onUnauthorized();
		throw error;
	}
}

const intervals = [
	[15, "Every 15 minutes"],
	[60, "Every hour"],
	[360, "Every 6 hours"],
	[1440, "Every day"],
] as const;

/** Run the same routines in the browser over example data, so the sample briefing is real logic. */
export function sampleRoutines(
	archive: KnowledgeArchive,
	now = new Date(),
): RoutinesData {
	const state = {
		now,
		archive,
		providers: sampleProviders(now),
		approvals: [],
	};
	const results = evaluateAll(state);
	const findings = results.flatMap((result) => result.findings);
	const at = new Date(now.getTime() - 3 * 60_000).toISOString();
	return {
		briefing: {
			...composeBriefing(findings),
			lastRunAt: at,
			approvals: 0,
			routines: {
				enabled: builtinRoutines.length,
				total: builtinRoutines.length,
			},
		},
		routines: builtinRoutines.map((routine) => ({
			id: routine.id,
			title: routine.title,
			description: routine.description,
			category: routine.category,
			enabled: true,
			intervalMinutes: routine.defaultIntervalMinutes,
			defaultIntervalMinutes: routine.defaultIntervalMinutes,
			lastRunAt: at,
			nextAt: null,
			open: findings.filter((item) => item.routine === routine.id).length,
		})),
		checks: [],
		runs: [],
		canManage: false,
	};
}

export function useRoutines({
	userId,
	sample,
	archive,
	onUnauthorized,
}: {
	userId?: string;
	sample: boolean;
	archive: KnowledgeArchive;
	onUnauthorized: () => void;
}) {
	const queryClient = useQueryClient();
	const key = routinesQueryKey(userId ?? "anonymous");
	const query = useQuery({
		queryKey: key,
		enabled: !sample && !!userId,
		refetchInterval: 60_000,
		queryFn: ({ signal }) => requestRoutines(signal, onUnauthorized),
	});
	const sampleData = useMemo(
		() => (sample ? sampleRoutines(archive) : undefined),
		[sample, archive],
	);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	async function send(command: Record<string, unknown>, done?: string) {
		if (sample || busy) return false;
		setBusy(true);
		setNotice("");
		try {
			await sessionRequest("/api/routines", command);
			if (done) setNotice(done);
			await queryClient.invalidateQueries({ queryKey: key, exact: true });
			return true;
		} catch (error) {
			if (error instanceof Response && error.status === 401) onUnauthorized();
			const message =
				error instanceof Response
					? (
							(await error.json().catch(() => null)) as {
								error?: string;
							} | null
						)?.error
					: undefined;
			setNotice(
				message ?? "That didn't work. Check the connection and try again.",
			);
			return false;
		} finally {
			setBusy(false);
		}
	}
	return {
		data: sample ? sampleData : query.data,
		failed: !sample && query.isError,
		busy,
		notice,
		send,
	};
}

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
					inventory. They never contact devices and spend no AI tokens; Hub AI
					and MCP agents read their findings.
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
			{model.notice && (
				<output className="block text-sm text-(--ancharr-warning)">
					{model.notice}
				</output>
			)}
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
									? "Add one below, or ask Hub AI to propose one for your approval."
									: "An administrator can add them."}
							</p>
						)}
					</section>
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
