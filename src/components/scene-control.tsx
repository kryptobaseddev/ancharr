import { useQuery } from "@tanstack/react-query";
import { Check, CircleHelp, Lightbulb, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { PinUnavailable } from "#/lib/pins/overview";
import { OfflineReadOnlyNotice } from "./offline-notice";
import type { PinProof } from "./pin-check";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

const SCENE_ACTION = "home_turn_on_scene";

export interface SceneList {
	connections: {
		providerId: string;
		providerName: string;
		controlsEnabled: boolean;
		checkedAt: string | null;
	}[];
	scenes: {
		providerId: string;
		sceneId: string;
		name: string;
		changes: string | null;
		kinds: string | null;
		known: boolean;
		reachable: boolean;
		/** Turning it on also asks for a PIN. */
		pin?: boolean;
	}[];
}

export interface SceneJob {
	id: string;
	action: string;
	actor: string;
	status: string;
	planHash: string;
	expiresAt: string;
	canReject?: boolean;
	input: { providerId?: string; sceneId?: string };
	result: {
		name?: string;
		applied?: string;
		observed?: string;
		turnedOnAt?: string;
	} | null;
	steps: { name: string; status: string }[];
}

const actors: Record<string, string> = {
	ui: "you",
	"hub-ai": "Hub AI",
	mcp: "an agent key",
};

/** "lock.front_door, light.hall, +2 more" as people say it. */
export const changesText = (changes: string) =>
	changes
		.split(", ")
		.map((part) => {
			const [domain, id] = part.split(".");
			if (!id) return part;
			const name = id.replaceAll("_", " ");
			return `${name.charAt(0).toUpperCase()}${name.slice(1)} (${domain.replaceAll("_", " ")})`;
		})
		.join(", ");

/** Said for every scene that opens the home or switches things it does not name. */
export function sceneWarning(kinds: string | null): string | undefined {
	const has = new Set(kinds?.split(", "));
	const opens = [
		["lock", "a lock"],
		["alarm_control_panel", "an alarm"],
		["cover", "a door, shade or other cover"],
		["valve", "a valve"],
	].flatMap(([kind, text]) => (has.has(kind) ? [text] : []));
	const hidden = has.has("group") || has.has("script");
	if (!opens.length && !hidden) return;
	return [
		opens.length && `This scene operates ${opens.join(", ")}.`,
		hidden &&
			"It runs a group or a script, which can switch more than is named here, locks included.",
		"Confirm it only when you know what it does there.",
	]
		.filter(Boolean)
		.join(" ");
}

/** What is known after a confirmation, and never more than Home Assistant reported. */
export function sceneOutcome({ status, result, steps }: SceneJob): {
	title: string;
	detail: string;
	state: "done" | "failed" | "unknown";
} {
	const at =
		result?.turnedOnAt && new Date(result.turnedOnAt).toLocaleTimeString();
	if (status === "succeeded")
		return {
			title: "Scene turned on",
			detail: `Home Assistant reports it turned on at ${at}. It does not say whether every device followed.`,
			state: "done",
		};
	if (
		["pending", "stale", "expired", "failed"].includes(status) &&
		!steps.some(({ name }) => name === "apply")
	)
		return {
			title: "Nothing was sent",
			detail:
				"The scene or its connection changed, or the plan expired. Check the connection and review the scene again.",
			state: "failed",
		};
	if (status === "failed")
		return {
			title: "Scene not turned on",
			detail:
				"Home Assistant refused it and reports no change. Its token may not be allowed to control scenes.",
			state: "failed",
		};
	return {
		title: "Not confirmed",
		detail: at
			? `Home Assistant did not confirm the request, but reports the scene turned on at ${at}. Look at the devices before you try again.`
			: "Home Assistant did not confirm that the scene turned on. Look at the devices before you try again. Ancharr does not repeat it.",
		state: "unknown",
	};
}

/** Turning on a scene: allowed per connection, confirmed one at a time, for administrators only. */
export function SceneControl({
	userId,
	onUnauthorized,
}: {
	userId?: string;
	onUnauthorized: () => void;
}) {
	const online = useOnlineStatus();
	const [plan, setPlan] = useState<SceneJob>();
	const [done, setDone] = useState<SceneJob>();
	const [working, setWorking] = useState(false);
	const [notice, setNotice] = useState("");
	const asking = useRef(false);
	// The keypad is loaded with the first PIN, so that scenes never wait for it or fail with it.
	const [keypad, setKeypad] = useState<typeof import("./pin-check")>();
	const query = useQuery<{ list: SceneList; jobs: SceneJob[] }, unknown>({
		queryKey: ["scene-control", userId ?? "current"],
		enabled: online,
		retry: false,
		refetchOnWindowFocus: false,
		queryFn: async ({ signal }) => {
			try {
				const [list, catalog] = await Promise.all([
					sessionRequest<{ result: SceneList }>(
						"/api/actions",
						{ action: "home_list_scenes", input: {} },
						signal,
					),
					sessionRequest<{ jobs: SceneJob[] }>(
						"/api/actions",
						undefined,
						signal,
					),
				]);
				return {
					list: list.result,
					jobs: catalog.jobs.filter(({ action }) => action === SCENE_ACTION),
				};
			} catch (error) {
				if (error instanceof Response && error.status === 401) onUnauthorized();
				throw error;
			}
		},
	});

	/** One request at a time; what failed is said, and the list is read again either way. */
	async function send<T>(body: unknown, problem: string) {
		if (!online || working) return;
		setWorking(true);
		setNotice("");
		try {
			return await sessionRequest<T>("/api/actions", body);
		} catch (error) {
			if (error instanceof Response && error.status === 401) onUnauthorized();
			else setNotice(problem);
		} finally {
			await query.refetch();
			setWorking(false);
		}
	}

	async function confirm(job: SceneJob) {
		const scene = query.data?.list.scenes.find(
			({ providerId, sceneId }) =>
				providerId === job.input.providerId && sceneId === job.input.sceneId,
		);
		let pin: PinProof | undefined;
		if (scene?.pin) {
			if (!online || working || asking.current) return;
			// The button stays enabled under the keypad, so that the focus can go back to it.
			asking.current = true;
			setNotice("");
			try {
				const loaded = keypad ?? (await import("./pin-check"));
				setKeypad(loaded);
				const proof = await loaded.askForPin({
					entityId: `scene:${scene.sceneId}`,
					job: job.id,
					planHash: job.planHash,
					title: `Turn on ${scene.name}`,
					subject: "Enter a PIN to turn on this scene once.",
				});
				// Closed without a PIN: the plan stays open and nothing was sent.
				if (!proof) return;
				pin = proof;
			} catch (error) {
				if (error instanceof Response && error.status === 401) onUnauthorized();
				else
					setNotice(
						error instanceof PinUnavailable
							? error.message
							: "Could not ask for the PIN. Nothing was sent. Try again.",
					);
				return;
			} finally {
				asking.current = false;
			}
		}
		const answer = await send<{ job: SceneJob }>(
			{ approve: job.id, planHash: job.planHash, pin },
			"Ancharr has no result for this scene. Its state below is what is recorded; it is not repeated.",
		);
		// Without an answer the journal knows whether anything was sent.
		const settled =
			answer?.job ??
			(await query.refetch()).data?.jobs.find(({ id }) => id === job.id);
		if (!settled || settled.status === "pending") return;
		setPlan(undefined);
		setDone(settled);
	}

	return (
		<>
			{keypad && <keypad.PinHost />}
			<SceneControlView
				list={query.data?.list}
				jobs={query.data?.jobs ?? []}
				failed={query.isError}
				busy={working || !online}
				working={working}
				notice={notice}
				plan={plan}
				done={done}
				onAccess={(providerId, enabled) =>
					void send(
						{ sceneAccess: { providerId, enabled } },
						"Could not change this. Check the connection first.",
					)
				}
				onPropose={async (providerId, sceneId) => {
					const answer = await send<{ job: SceneJob }>(
						{ action: SCENE_ACTION, input: { providerId, sceneId } },
						"Could not prepare this scene. Check the connection and try again.",
					);
					if (answer) setPlan(answer.job);
				}}
				onReview={setPlan}
				onConfirm={(job) => void confirm(job)}
				onDismiss={async (job) => {
					const answer = await send(
						{ reject: job.id, planHash: job.planHash },
						"Could not dismiss this proposal.",
					);
					if (answer) setPlan(undefined);
				}}
				onClose={() => {
					setPlan(undefined);
					setDone(undefined);
					setNotice("");
				}}
			/>
		</>
	);
}

export function SceneControlView({
	list,
	jobs,
	failed,
	busy,
	working,
	notice,
	plan,
	done,
	onAccess,
	onPropose,
	onReview,
	onConfirm,
	onDismiss,
	onClose,
}: {
	list?: SceneList;
	jobs: SceneJob[];
	failed: boolean;
	busy: boolean;
	working: boolean;
	notice: string;
	plan?: SceneJob;
	done?: SceneJob;
	onAccess: (providerId: string, enabled: boolean) => void;
	onPropose: (providerId: string, sceneId: string) => void;
	onReview: (job: SceneJob) => void;
	onConfirm: (job: SceneJob) => void;
	onDismiss: (job: SceneJob) => void;
	onClose: () => void;
}) {
	const view = done ? "done" : plan ? "plan" : "list";
	const heading = useRef<HTMLHeadingElement>(null);
	const shown = useRef(view);
	useEffect(() => {
		// The button that was pressed is gone with its view: the next one starts at its heading.
		if (shown.current !== view) heading.current?.focus();
		shown.current = view;
	}, [view]);
	const sceneOf = ({ input }: SceneJob) =>
		list?.scenes.find(
			({ providerId, sceneId }) =>
				providerId === input.providerId && sceneId === input.sceneId,
		);
	const nameOf = (job: SceneJob) =>
		job.result?.name ?? sceneOf(job)?.name ?? job.input.sceneId ?? "Scene";
	const connectionOf = ({ input }: SceneJob) =>
		list?.connections.find(({ providerId }) => providerId === input.providerId)
			?.providerName ?? "Home Assistant";
	const problem = notice && (
		<output className="block text-sm text-(--ancharr-warning)">{notice}</output>
	);

	if (done) {
		const { title, detail, state } = sceneOutcome(done);
		const Icon = { done: Check, failed: X, unknown: CircleHelp }[state];
		return (
			<section className="hub-card space-y-4" aria-label={title}>
				<span
					className={`hub-icon ${state === "done" ? "text-primary" : "text-(--ancharr-warning)"}`}
				>
					<Icon aria-hidden />
				</span>
				<h3 ref={heading} tabIndex={-1} className="hub-heading outline-hidden">
					{title}
				</h3>
				<p className="wrap-anywhere">
					{nameOf(done)} · {connectionOf(done)}
				</p>
				<p className="text-sm text-(--ancharr-secondary)">{detail}</p>
				{state === "done" && (
					<p className="hub-caption">
						Ancharr did not record how the devices were before, so it cannot put
						them back.
					</p>
				)}
				<Button className="h-11 w-full" onClick={onClose}>
					Back to scenes
				</Button>
			</section>
		);
	}

	if (plan) {
		const scene = sceneOf(plan);
		const changes = scene?.changes;
		const warning = sceneWarning(scene?.kinds ?? null);
		// Never a confirmation without what is confirmed: a failed check leaves no scene to show.
		const ready = !failed && scene?.known && scene.reachable;
		return (
			<section
				className="hub-card space-y-4"
				aria-label="Confirm scene"
				data-urgent
			>
				<h3 ref={heading} tabIndex={-1} className="hub-heading outline-hidden">
					Turn on {nameOf(plan)}?
				</h3>
				<dl className="divide-y text-sm">
					{[
						["Connection", connectionOf(plan)],
						[
							"Switches",
							changes
								? changesText(changes)
								: ready
									? "Home Assistant does not say what this scene switches"
									: "Not known now",
						],
						["Proposed by", actors[plan.actor] ?? plan.actor],
						["Expires", new Date(plan.expiresAt).toLocaleTimeString()],
					].map(([term, value]) => (
						<div key={term} className="flex justify-between gap-4 py-3">
							<dt className="hub-caption shrink-0">{term}</dt>
							<dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
						</div>
					))}
				</dl>
				{warning && (
					<p role="note" className="text-sm text-(--ancharr-warning)">
						{warning}
					</p>
				)}
				{!ready && (
					<p role="note" className="text-sm text-(--ancharr-warning)">
						{failed
							? "Ancharr could not load this scene again, so what is shown may be old. Close this and reload the page, then review it again."
							: "The last check of this connection does not say what the scene switches. Check the connection first, then review it again."}
					</p>
				)}
				{/(^|, )(switch|button)([.,]|$)/.test(
					`${scene?.kinds}, ${changes}`,
				) && (
					<p className="hub-caption">
						It also works a switch or button. Ancharr cannot tell whether one of
						them opens a door or a gate.
					</p>
				)}
				<p className="hub-caption">
					Ancharr checks the scene again, turns it on once and reads back what
					Home Assistant reports. It cannot be undone from here.
				</p>
				{scene?.pin && (
					<p className="hub-caption">It asks for a PIN before it turns on.</p>
				)}
				{problem}
				<OfflineReadOnlyNotice message="Scenes cannot be turned on while offline." />
				<Button
					className="h-12 w-full"
					disabled={busy || !ready}
					onClick={(event) => {
						// Safari does not focus a clicked button, and the keypad gives the focus back.
						event.currentTarget.focus();
						onConfirm(plan);
					}}
				>
					<Lightbulb aria-hidden />
					{working ? "Waiting for Home Assistant…" : "Turn on scene"}
				</Button>
				{plan.canReject && (
					<Button
						variant="secondary"
						className="h-11 w-full"
						disabled={busy}
						onClick={() => onDismiss(plan)}
					>
						Dismiss proposal
					</Button>
				)}
				<Button
					variant="ghost"
					className="h-11 w-full"
					disabled={working}
					onClick={onClose}
				>
					Not now
				</Button>
			</section>
		);
	}

	if (failed)
		return (
			<section className="hub-card" role="alert">
				<h3 className="hub-heading">Scene controls unavailable</h3>
				<p className="hub-caption mt-2">
					Ancharr could not load them. The readings below are not affected.
				</p>
			</section>
		);
	if (!list?.connections.length) return null;
	return (
		<section className="hub-card space-y-4" aria-labelledby="scenes-title">
			<h3
				id="scenes-title"
				ref={heading}
				tabIndex={-1}
				className="hub-heading outline-hidden"
			>
				Scenes
			</h3>
			<OfflineReadOnlyNotice message="Scenes cannot be turned on while offline." />
			{problem}
			{jobs
				.filter(({ status }) => status === "pending")
				.map((job) => (
					<div
						key={job.id}
						data-urgent
						className="flex flex-wrap items-center justify-between gap-3"
					>
						<span className="min-w-0">
							<strong className="block wrap-anywhere">{nameOf(job)}</strong>
							<span className="hub-caption block">
								Proposed by {actors[job.actor] ?? job.actor} · Expires{" "}
								{new Date(job.expiresAt).toLocaleTimeString()}
							</span>
						</span>
						<Button
							variant="secondary"
							className="min-h-11"
							disabled={busy}
							onClick={() => onReview(job)}
						>
							Review
						</Button>
					</div>
				))}
			{list.connections.map((connection) => {
				const scenes = list.scenes.filter(
					({ providerId }) => providerId === connection.providerId,
				);
				const label = `scene-access-${connection.providerId}`;
				return (
					<div key={connection.providerId} className="space-y-2">
						<div className="flex items-center justify-between gap-4">
							<div className="min-w-0">
								<strong id={label} className="block wrap-anywhere">
									Allow scenes · {connection.providerName}
								</strong>
								<span className="hub-caption block">
									Off by default. Each scene still asks you first. Turns off
									again if the address or token changes.
								</span>
							</div>
							<Switch
								aria-labelledby={label}
								checked={connection.controlsEnabled}
								disabled={busy}
								onCheckedChange={(enabled) =>
									onAccess(connection.providerId, enabled)
								}
							/>
						</div>
						{connection.controlsEnabled &&
							(scenes.length ? (
								<ul className="divide-y">
									{scenes.map((scene) => (
										<li
											key={scene.sceneId}
											className="flex items-center justify-between gap-3 py-3"
										>
											<span className="min-w-0">
												<strong className="block wrap-anywhere">
													{scene.name}
												</strong>
												<span className="hub-caption block wrap-anywhere">
													{!scene.reachable
														? "Not reachable in the last check"
														: !scene.known
															? "Check the connection once to see what it switches"
															: scene.changes
																? changesText(scene.changes)
																: "Home Assistant does not say what it switches"}
													{scene.pin && " · Asks for a PIN"}
												</span>
											</span>
											<Button
												variant="outline"
												className="h-11 shrink-0"
												aria-label={`Turn on ${scene.name}`}
												disabled={busy || !scene.reachable || !scene.known}
												onClick={() =>
													onPropose(scene.providerId, scene.sceneId)
												}
											>
												Turn on
											</Button>
										</li>
									))}
								</ul>
							) : (
								<p className="hub-caption">
									The last check listed no scenes by name.
								</p>
							))}
					</div>
				);
			})}
		</section>
	);
}
