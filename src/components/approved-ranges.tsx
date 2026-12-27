import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type FormEvent,
	type ReactElement,
	useEffect,
	useRef,
	useState,
} from "react";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import {
	catalogQuery,
	providersQueryKey,
	type RangeLists,
} from "./connections";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { refusal } from "./setup-agent-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Named = { id: string; name: string };
/** What a change does, asked before the owner confirms and answered again once it is made. */
export interface RangeEffect {
	cidr: string;
	/** The range is never contacted from then on, chosen or because a wider approval covers it. */
	exceptionAdded: boolean;
	/** Smaller approved ranges inside it that stay allowed. */
	stillCoveredBy: string[];
	stops: Named[];
	keeps: Named[];
	/** Saved by a name whose proxy does not say which device answers. */
	unknown: (Named & { host: string })[];
}
type Change = "withdraw" | "never-contact";

/** One address reads better without its /32. */
const shown = (cidr: string) => cidr.replace(/\/32$/, "");
const day = (at: string) => new Date(at).toLocaleDateString();
const names = (items: readonly Named[]) =>
	items.map((item) => `“${item.name}”`).join(", ");

/** The exact effect of a change, in the owner's words. */
export function effectLines(change: Change, effect: RangeEffect): string[] {
	const { cidr, exceptionAdded, stillCoveredBy, stops, keeps, unknown } =
		effect;
	const range = shown(cidr);
	return [
		change === "never-contact"
			? `Ancharr never contacts ${range} again, whatever else you approve, until you allow it again here.`
			: exceptionAdded
				? `A wider network you approved also covers ${range}, so removing the approval adds ${range} to “Never contact”.`
				: `Scans stop in ${range}, and so do connections a scan found there.`,
		stops.length
			? `These connections stop: ${names(stops)}.`
			: "No saved connection stops.",
		...(keeps.length ? [`These keep working: ${names(keeps)}.`] : []),
		...[...new Set(unknown.map(({ host }) => host))].map(
			(host) =>
				`Ancharr cannot tell where ${host} leads. Remove that connection if it is this device.`,
		),
		...(stillCoveredBy.length
			? [`Still approved inside it: ${stillCoveredBy.map(shown).join(", ")}.`]
			: []),
	];
}

/** What the owner sees before a change, with the connections it reaches named. */
export function RangeConfirm({
	change,
	effect,
	busy,
	onConfirm,
	onCancel,
}: {
	change: Change;
	effect: RangeEffect;
	busy: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}): ReactElement {
	const title = useRef<HTMLHeadingElement>(null);
	useEffect(() => title.current?.focus(), []);
	const never = change === "never-contact";
	return (
		<section className="setup-card space-y-3" aria-labelledby="range-confirm">
			<h3
				id="range-confirm"
				ref={title}
				tabIndex={-1}
				className="font-medium outline-none"
			>
				{never
					? `Never contact ${shown(effect.cidr)}?`
					: `Remove the approval for ${shown(effect.cidr)}?`}
			</h3>
			<ul className="list-disc space-y-1 pl-5 text-sm wrap-anywhere">
				{effectLines(change, effect).map((line) => (
					<li key={line}>{line}</li>
				))}
				<li>Nothing recorded is deleted.</li>
			</ul>
			<div className="flex flex-wrap gap-2">
				<Button
					type="button"
					variant="destructive"
					className="min-h-11"
					disabled={busy}
					aria-disabled={busy}
					onClick={onConfirm}
				>
					{busy ? "Saving…" : never ? "Never contact it" : "Remove approval"}
				</Button>
				<Button
					type="button"
					variant="ghost"
					className="min-h-11"
					onClick={onCancel}
				>
					Go back
				</Button>
			</div>
		</section>
	);
}

/** Both lists, each entry with who added it, when, and how to change it. */
export function RangeList({
	lists,
	userId,
	busy,
	onChange,
	onLift,
}: {
	lists: RangeLists;
	userId: string;
	busy: boolean;
	onChange: (change: Change, cidr: string) => void;
	onLift: (cidr: string) => void;
}): ReactElement {
	const who = (id: string) => (id === userId ? "you" : "another administrator");
	return (
		<>
			{lists.approvedRanges.length ? (
				<ul className="auth-list">
					{lists.approvedRanges.map(
						({ cidr, kind, confirmedAt, approvedBy }) => (
							<li key={cidr} className="auth-list-row">
								<span>
									<strong>{cidr}</strong>
									<small>
										{kind === "tailscale" ? "Tailscale" : "Home network"} ·
										Approved by {who(approvedBy)} on {day(confirmedAt)}
									</small>
								</span>
								<div className="flex flex-wrap gap-2">
									<Button
										type="button"
										variant="outline"
										className="min-h-11"
										disabled={busy}
										aria-disabled={busy}
										aria-label={`Remove the approval for ${cidr}`}
										onClick={() => onChange("withdraw", cidr)}
									>
										Remove
									</Button>
									<Button
										type="button"
										variant="ghost"
										className="min-h-11"
										disabled={busy}
										aria-disabled={busy}
										aria-label={`Never contact ${cidr}`}
										onClick={() => onChange("never-contact", cidr)}
									>
										Never contact
									</Button>
								</div>
							</li>
						),
					)}
				</ul>
			) : (
				<p className="text-sm">
					None yet. Starting a scan approves the ranges you enter.
				</p>
			)}
			{lists.exceptions.length > 0 && (
				<div>
					<h3 className="font-semibold">Never contacted</h3>
					<ul className="auth-list mt-2">
						{lists.exceptions.map(({ cidr, addedAt, addedBy }) => (
							<li key={cidr} className="auth-list-row">
								<span>
									<strong>{shown(cidr)}</strong>
									<small>
										Added by {who(addedBy)} on {day(addedAt)}
									</small>
								</span>
								<Button
									type="button"
									variant="outline"
									className="min-h-11"
									disabled={busy}
									aria-disabled={busy}
									aria-label={`Allow ${shown(cidr)} again`}
									onClick={() => onLift(cidr)}
								>
									Allow again
								</Button>
							</li>
						))}
					</ul>
				</div>
			)}
		</>
	);
}

/** Where Ancharr may go, for administrators, with both ways to take that back. */
export function ApprovedRanges({
	userId,
	onUnauthorized,
}: {
	userId: string;
	onUnauthorized?: () => void;
}): ReactElement | null {
	const cache = useQueryClient();
	const { data, isError } = useQuery(catalogQuery(userId));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [asked, setAsked] = useState<{ change: Change; effect: RangeEffect }>();
	const online = useOnlineStatus();
	const writesDisabled = busy || !online;
	const heading = useRef<HTMLHeadingElement>(null);

	async function post<T>(body: Record<string, string>): Promise<T | null> {
		if (writesDisabled) return null;
		setBusy(true);
		setError("");
		setNotice("");
		try {
			return await sessionRequest<T>("/api/providers", body);
		} catch (reason) {
			if (reason instanceof Response && reason.status === 401)
				onUnauthorized?.();
			setError(
				(await refusal(reason))?.error ??
					"Could not reach the hub, so this may not have been saved. Check the list, then try again.",
			);
			// The hub may have acted before the reply was lost.
			void cache.invalidateQueries({ queryKey: providersQueryKey(userId) });
			return null;
		} finally {
			setBusy(false);
		}
	}
	function done(lists: RangeLists, text: string) {
		const queryKey = providersQueryKey(userId);
		const { approvedRanges, exceptions } = lists;
		cache.setQueryData(
			catalogQuery(userId).queryKey,
			(current) => current && { ...current, approvedRanges, exceptions },
		);
		// A stopped connection says why in its reading.
		void cache.invalidateQueries({ queryKey });
		setNotice(text);
		heading.current?.focus();
	}
	async function ask(change: Change, cidr: string): Promise<boolean> {
		setAsked(undefined);
		const effect = await post<RangeEffect>({
			action: "range-effect",
			cidr,
			change,
		});
		if (effect) setAsked({ change, effect });
		return effect !== null;
	}
	async function confirm() {
		if (!asked) return;
		const { change, effect } = asked;
		const reply = await post<RangeEffect & RangeLists>({
			action: change === "withdraw" ? "withdraw-range" : "never-contact",
			cidr: effect.cidr,
		});
		if (!reply) return;
		setAsked(undefined);
		// The answer, not the preview: something may have changed in between.
		done(reply, effectLines(change, reply).join(" "));
	}
	async function lift(cidr: string) {
		const reply = await post<RangeLists>({ action: "lift-exception", cidr });
		if (reply)
			done(
				reply,
				`${shown(cidr)} is no longer on “Never contact”. Scans there still need an approved network.`,
			);
	}
	async function add(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (writesDisabled) return;
		const form = event.currentTarget;
		const cidr = String(new FormData(form).get("cidr") ?? "").trim();
		if (!cidr) return setError("Enter an address or a range.");
		if (await ask("never-contact", cidr)) form.reset();
	}

	if (!data)
		return isError ? (
			<section className="hub-card">
				<h2 className="hub-heading">Networks Ancharr may contact</h2>
				<p className="hub-caption">The list could not be loaded.</p>
			</section>
		) : null;
	if (!data.approvedRanges || !data.exceptions) return null;
	const lists = {
		approvedRanges: data.approvedRanges,
		exceptions: data.exceptions,
	};
	return (
		<section
			className="hub-card space-y-4"
			aria-labelledby="approved-ranges"
			aria-busy={busy}
		>
			<header className="space-y-1">
				<h2
					id="approved-ranges"
					ref={heading}
					tabIndex={-1}
					className="hub-heading outline-none"
				>
					Networks Ancharr may contact
				</h2>
				<p className="hub-caption">
					Remove: scans stop there. Connections you saved by address keep
					working.
				</p>
				<p className="hub-caption">
					Never contact: those connections stop too, whatever else you approve.
				</p>
			</header>
			<OfflineReadOnlyNotice message="Approved network range changes are disabled while offline." />
			<output className="block text-sm empty:hidden">{notice}</output>
			{error && (
				<p
					id="approved-ranges-error"
					role="alert"
					className="text-sm text-(--ancharr-warning)"
				>
					{error}
				</p>
			)}
			{asked && (
				<RangeConfirm
					key={`${asked.change}${asked.effect.cidr}`}
					{...asked}
					busy={writesDisabled}
					onConfirm={() => void confirm()}
					onCancel={() => {
						setAsked(undefined);
						heading.current?.focus();
					}}
				/>
			)}
			<RangeList
				lists={lists}
				userId={userId}
				busy={writesDisabled}
				onChange={(change, cidr) => void ask(change, cidr)}
				onLift={(cidr) => void lift(cidr)}
			/>
			<form
				className="space-y-1.5"
				noValidate
				onSubmit={(event) => void add(event)}
			>
				<Label htmlFor="never-contact">Address or range to never contact</Label>
				<div className="flex gap-2">
					<Input
						id="never-contact"
						name="cidr"
						className="h-11"
						placeholder="192.168.1.20"
						autoCapitalize="off"
						autoComplete="off"
						spellCheck={false}
						maxLength={18}
						disabled={writesDisabled}
						aria-describedby={error ? "approved-ranges-error" : undefined}
					/>
					<Button
						type="submit"
						variant="outline"
						className="h-11"
						disabled={writesDisabled}
					>
						Review
					</Button>
				</div>
			</form>
		</section>
	);
}
