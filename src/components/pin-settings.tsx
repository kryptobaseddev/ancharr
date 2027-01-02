import { useQuery } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import {
	assertSecureForPin,
	type PinOverview,
	type PinState,
	PinUnavailable,
} from "#/lib/pins/overview";
import type { SceneList } from "./scene-control";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Switch } from "./ui/switch";

const stateText: Record<PinState, string> = {
	none: "No PIN",
	on: "PIN set",
	off: "PIN switched off",
	guessed: "PIN switched off after too many wrong tries",
};

const pinPattern = /^(?:\d{4}|\d{6}|\d{8})$/;

/** Two equal entries of 4, 6 or 8 digits, and the current PIN when a person changes their own. */
function PinForm({
	label,
	askCurrent,
	busy,
	onSave,
	onCancel,
}: {
	label: string;
	askCurrent?: boolean;
	busy: boolean;
	onSave: (pin: string, current: string) => Promise<void>;
	onCancel: () => void;
}) {
	const id = useId();
	const [problem, setProblem] = useState<{ field: string; text: string }>();
	const field = (name: string, text: string, focus = false) => (
		<>
			<Label htmlFor={`${id}-${name}`}>{text}</Label>
			<Input
				id={`${id}-${name}`}
				name={name}
				type="password"
				inputMode="numeric"
				// A PIN is not this site's password, so the browser should not offer to save it.
				autoComplete="off"
				maxLength={8}
				aria-invalid={problem?.field === name || undefined}
				aria-describedby={
					[
						name === "pin" && `${id}-hint`,
						problem?.field === name && `${id}-problem`,
					]
						.filter(Boolean)
						.join(" ") || undefined
				}
				autoFocus={focus}
				required
			/>
		</>
	);
	return (
		<form
			className="auth-form compact w-full"
			aria-label={label}
			onSubmit={async (event) => {
				event.preventDefault();
				const form = event.currentTarget;
				const data = new FormData(form);
				const read = (name: string) => String(data.get(name) ?? "");
				const wrong = (field: string, text: string) => {
					setProblem({ field, text });
					form.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus();
				};
				const pin = read("pin");
				if (!pinPattern.test(pin))
					return wrong(
						"pin",
						"Use 4, 6 or 8 digits. Six or more are harder to guess.",
					);
				if (pin !== read("repeat"))
					return wrong(
						"repeat",
						"The two entries differ. Enter the new PIN twice.",
					);
				setProblem(undefined);
				await onSave(pin, read("current"));
			}}
		>
			{askCurrent && field("current", "Current PIN", true)}
			{field("pin", "New PIN", !askCurrent)}
			<p id={`${id}-hint`} className="auth-hint">
				4, 6 or 8 digits. Use at least six, and no birthday.
			</p>
			{field("repeat", "New PIN again")}
			{problem && (
				<p id={`${id}-problem`} className="auth-error" role="alert">
					{problem.text}
				</p>
			)}
			<Button type="submit" className="h-11" disabled={busy}>
				Save PIN
			</Button>
			<Button
				type="button"
				variant="ghost"
				className="h-11"
				disabled={busy}
				onClick={onCancel}
			>
				Cancel
			</Button>
		</form>
	);
}

/** What the hub refused, in words; the body never holds a PIN. */
async function refusal(error: unknown): Promise<string> {
	if (error instanceof PinUnavailable) return error.message;
	if (!(error instanceof Response))
		return "Could not reach the hub. Try again.";
	const body = (await error.json().catch(() => ({}))) as {
		error?: string;
		remaining?: number;
		lockedUntil?: number;
	};
	if (body.lockedUntil)
		return `Too many wrong tries. Try again after ${new Date(body.lockedUntil).toLocaleTimeString()}.`;
	if (body.remaining !== undefined)
		return `The current PIN is not right. Tries left: ${body.remaining}.`;
	return body.error ?? "Could not save this. Try again.";
}

/**
 * PINs for home actions. An owner decides who has one and which scenes ask for it; everybody else
 * can change their own.
 */
export function PinSettings({
	userId,
	onFreshSession,
}: {
	userId: string;
	onFreshSession: (retry: () => Promise<void>) => void;
}) {
	const online = useOnlineStatus();
	const [editing, setEditing] = useState<string | null>(null);
	const [working, setWorking] = useState(false);
	const [notice, setNotice] = useState("");
	const [problem, setProblem] = useState("");
	const busy = working || !online;
	const heading = useRef<HTMLHeadingElement>(null);
	/** The form goes away with the focus in it, so the focus moves to the heading above. */
	const close = () => {
		setEditing(null);
		heading.current?.focus();
	};
	const query = useQuery({
		queryKey: ["pins", userId],
		enabled: online,
		retry: false,
		refetchOnWindowFocus: false,
		gcTime: 0,
		queryFn: async ({ signal }) => {
			const overview = await sessionRequest<PinOverview>(
				"/api/pins",
				undefined,
				signal,
			);
			const scenes = overview.owner
				? (
						await sessionRequest<{ result: SceneList }>(
							"/api/actions",
							{ action: "home_list_scenes", input: {} },
							signal,
						)
					).result
				: undefined;
			return { overview, scenes };
		},
	});
	const overview = query.data?.overview;
	// One rule for a scene, whichever connection it came from.
	const scenes = [
		...new Map(
			(query.data?.scenes?.scenes ?? []).map((scene) => [scene.sceneId, scene]),
		).values(),
	];

	/** Start something that needs a recent sign-in: first that, then the thing itself. */
	async function freshly(start: () => void | Promise<void>) {
		setNotice("");
		setProblem("");
		const now = (await query.refetch()).data?.overview;
		if (now?.fresh) return start();
		onFreshSession(async () => {
			await query.refetch();
			await start();
		});
	}

	async function save(body: unknown, done: string) {
		if (busy) return;
		setWorking(true);
		setNotice("");
		setProblem("");
		try {
			assertSecureForPin();
			await sessionRequest("/api/pins", body);
			if (editing) close();
			setNotice(done);
		} catch (error) {
			setProblem(await refusal(error));
		} finally {
			await query.refetch();
			setWorking(false);
		}
	}

	if (query.isError)
		return (
			<section className="hub-card auth-settings-section">
				<h2 className="hub-heading">Home PINs</h2>
				<p className="auth-error" role="alert">
					Could not load the PIN settings.
				</p>
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={() => void query.refetch()}
				>
					Try again
				</Button>
			</section>
		);
	// Somebody without a PIN who cannot make one has nothing to do here.
	if (!overview || (!overview.owner && overview.own !== "on")) return null;
	if (!overview.available)
		return (
			<section className="hub-card auth-settings-section">
				<h2 className="hub-heading">Home PINs</h2>
				<p className="hub-caption">
					{overview.reason === "key"
						? "PINs are off, because this server has no master key. Set ANCHARR_MASTER_KEY as the install guide describes, then restart Ancharr."
						: "Sign out and sign in again with your own account to manage PINs."}
				</p>
			</section>
		);
	const anyPin = overview.people.some(({ state }) => state === "on");

	return (
		<section
			className="hub-card auth-settings-section"
			aria-labelledby="pin-settings-title"
			aria-busy={working}
		>
			<header>
				<span className="hub-icon text-primary">
					<KeyRound aria-hidden />
				</span>
				<div>
					<h2
						id="pin-settings-title"
						ref={heading}
						tabIndex={-1}
						className="hub-heading"
					>
						Home PINs
					</h2>
					<p className="hub-caption">
						A quick extra check before a scene turns on, for example on a shared
						tablet. It never replaces signing in or confirming.
					</p>
				</div>
			</header>
			{overview.own === "on" &&
				(editing === "own" ? (
					<PinForm
						label="Change your PIN"
						askCurrent
						busy={busy}
						onSave={(pin, current) =>
							save({ changeOwn: { current, pin } }, "Your PIN was changed.")
						}
						onCancel={close}
					/>
				) : (
					<Button
						type="button"
						variant="outline"
						className="h-11"
						disabled={busy}
						onClick={() => void freshly(() => setEditing("own"))}
					>
						Change your PIN
					</Button>
				))}
			{overview.owner && (
				<>
					<h3 className="text-sm font-medium">People</h3>
					<div className="auth-list">
						{overview.people.map(({ id, name, state, lockedUntil }) => (
							<div className="auth-list-row" key={id}>
								<span>
									<strong>{name}</strong>
									<small>
										{stateText[state]}
										{lockedUntil > Date.now() &&
											` · Waiting until ${new Date(lockedUntil).toLocaleTimeString()} after wrong tries`}
									</small>
								</span>
								{editing === id ? (
									<PinForm
										label={`New PIN for ${name}`}
										busy={busy}
										onSave={(pin) =>
											save(
												state === "on"
													? { change: { userId: id, pin } }
													: { set: { userId: id, pin } },
												`The PIN of ${name} was saved.`,
											)
										}
										onCancel={close}
									/>
								) : (
									<>
										{lockedUntil > Date.now() && (
											<Button
												type="button"
												variant="outline"
												className="h-11"
												aria-label={`End the wait for ${name}`}
												disabled={busy}
												onClick={() =>
													void freshly(() =>
														save(
															{ resetLockout: id },
															`${name} can try again now.`,
														),
													)
												}
											>
												End wait
											</Button>
										)}
										<Button
											type="button"
											variant="outline"
											className="h-11"
											aria-label={`${state === "on" ? "Replace" : "Set"} PIN for ${name}`}
											disabled={busy}
											onClick={() => void freshly(() => setEditing(id))}
										>
											{state === "on" ? "Replace PIN" : "Set PIN"}
										</Button>
										{state === "on" && (
											<Button
												type="button"
												variant="ghost"
												className="h-11"
												aria-label={`Switch off PIN for ${name}`}
												disabled={busy}
												onClick={() =>
													void freshly(() =>
														save(
															{ disable: id },
															`The PIN of ${name} is switched off.`,
														),
													)
												}
											>
												Switch off
											</Button>
										)}
									</>
								)}
							</div>
						))}
					</div>
					<h3 className="text-sm font-medium">Scenes that ask for a PIN</h3>
					{!scenes.length ? (
						<p className="hub-caption">
							No scenes yet. They appear after a check of a Home Assistant
							connection.
						</p>
					) : (
						<div className="auth-list">
							{scenes.map((scene) => {
								const key = `scene:${scene.sceneId}`;
								return (
									<div className="auth-list-row" key={key}>
										<span>
											<strong id={key}>{scene.name}</strong>
											{scene.pin && !anyPin && (
												<small>
													Nobody has a PIN, so nobody can turn it on here.
												</small>
											)}
										</span>
										<Switch
											aria-labelledby={key}
											checked={scene.pin === true}
											// Without any PIN the scene would be closed to everybody.
											disabled={busy || (!anyPin && !scene.pin)}
											onCheckedChange={(secure) =>
												void freshly(() =>
													save(
														{ protect: { entityId: key, secure } },
														secure
															? `${scene.name} now asks for a PIN.`
															: `${scene.name} no longer asks for a PIN.`,
													),
												)
											}
										/>
									</div>
								);
							})}
						</div>
					)}
					{!anyPin && scenes.length > 0 && (
						<p className="hub-caption">Set a PIN for somebody first.</p>
					)}
					<p className="hub-caption">
						The rule holds for every connection that has the scene. It protects
						scenes in Ancharr only. Home Assistant, its app and the devices
						themselves do not ask for this PIN.
					</p>
				</>
			)}
			{notice && <output className="auth-success">{notice}</output>}
			{problem && (
				<p className="auth-error" role="alert">
					{problem}
				</p>
			)}
		</section>
	);
}
