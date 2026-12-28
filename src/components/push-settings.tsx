import { Bell, BellOff, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { useOnlineStatus } from "#/lib/offline-status";
import {
	filterPushEventsForRole,
	isAdminPushEvent,
	PUSH_EVENT_LABELS,
	type PushEvent,
	type PushSubscriptionRecord,
	pushEventsForRole,
} from "#/lib/push";
import {
	defaultPushEvents,
	loadCurrentPushState,
	PushApiError,
	type PushAvailability,
	pushAvailability,
	revokeCurrentPushSubscription,
	savePushEvents,
	sendTestPush,
	subscribeCurrentBrowser,
} from "#/lib/push-client";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";

function messageOf(error: unknown, fallback: string): string {
	return error instanceof Error && error.message ? error.message : fallback;
}

export function PushSettings({
	isAdmin = false,
	onKeepInAppOnly,
}: {
	isAdmin?: boolean;
	onKeepInAppOnly?: () => void;
} = {}) {
	const [availability, setAvailability] = useState<PushAvailability>({
		supported: false,
		reason: "Checking browser support…",
	});
	const [record, setRecord] = useState<PushSubscriptionRecord>();
	const [events, setEvents] = useState<PushEvent[]>();
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState<"enable" | "events" | "test" | "remove">();
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();
	const writesDisabled = busy !== undefined || !online;
	const availableEvents = pushEventsForRole(isAdmin);
	const selectedEvents = filterPushEventsForRole(
		events ?? defaultPushEvents(),
		isAdmin,
	);

	useEffect(() => {
		let active = true;
		const support = pushAvailability();
		setAvailability(support);
		if (!support.supported) {
			setLoading(false);
			return () => {
				active = false;
			};
		}
		loadCurrentPushState()
			.then((state) => {
				if (!active) return;
				setRecord(state.record);
				if (state.record) setEvents(state.record.events);
			})
			.catch((loadError) => {
				if (active)
					setError(
						messageOf(loadError, "Could not load notification settings."),
					);
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, []);

	async function enable() {
		if (writesDisabled) return;
		setBusy("enable");
		setError("");
		setNotice("");
		try {
			const requested = filterPushEventsForRole(
				events ?? defaultPushEvents(),
				isAdmin,
			);
			const saved = await subscribeCurrentBrowser(requested);
			setRecord(saved);
			setEvents(filterPushEventsForRole(saved.events, isAdmin));
			setNotice("Notifications are enabled for this browser.");
		} catch (enableError) {
			setAvailability(pushAvailability());
			setError(messageOf(enableError, "Could not enable notifications."));
		} finally {
			setBusy(undefined);
		}
	}

	async function toggleEvent(event: PushEvent, checked: boolean) {
		if (!record || writesDisabled) return;
		if (!isAdmin && isAdminPushEvent(event)) return;
		const previous = events;
		const base = filterPushEventsForRole(
			events ?? defaultPushEvents(),
			isAdmin,
		);
		const next = checked
			? base.includes(event)
				? base
				: [...base, event]
			: base.filter((item) => item !== event);
		setEvents(next);
		setBusy("events");
		setError("");
		setNotice("");
		try {
			await savePushEvents(record.endpoint, next);
			setNotice("Notification choices saved.");
		} catch (saveError) {
			setEvents(previous);
			setError(messageOf(saveError, "Could not save notification choices."));
		} finally {
			setBusy(undefined);
		}
	}

	async function test() {
		if (!record || writesDisabled) return;
		setBusy("test");
		setError("");
		setNotice("");
		try {
			await sendTestPush(record.endpoint);
			setNotice(
				"The push service accepted the test notification. It can take a moment to appear, and device or browser settings (such as Focus or Do Not Disturb) may still hide it.",
			);
		} catch (testError) {
			if (testError instanceof PushApiError && testError.status === 410) {
				setRecord(undefined);
			}
			setError(messageOf(testError, "Could not send a test notification."));
		} finally {
			setBusy(undefined);
		}
	}

	async function remove() {
		if (writesDisabled) return;
		setBusy("remove");
		setError("");
		setNotice("");
		try {
			await revokeCurrentPushSubscription(record?.endpoint);
			setRecord(undefined);
			setNotice("Notifications are off for this browser.");
		} catch (removeError) {
			setError(messageOf(removeError, "Could not turn off notifications."));
		} finally {
			setBusy(undefined);
		}
	}

	return (
		<section
			className="hub-card auth-settings-section"
			aria-busy={loading || busy !== undefined}
		>
			<header>
				<span className="hub-icon text-primary">
					<Bell aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Push notifications</h2>
					<p className="hub-caption">
						Opt in on each browser. Nothing is sent until you tap Enable and
						allow notifications. Alerts contain only a general message, not
						private homelab details.
					</p>
				</div>
				<span className={record ? "hub-status" : "hub-status warn"}>
					{record ? "Enabled" : loading ? "Checking" : "Off"}
				</span>
			</header>
			<OfflineReadOnlyNotice message="Push notification changes and tests are disabled while offline." />
			{!availability.supported && !loading && (
				<p className="hub-caption">{availability.reason}</p>
			)}
			{record ? (
				<>
					<fieldset
						className="auth-form compact m-0 min-w-0 border-0 p-0"
						disabled={writesDisabled}
					>
						<legend className="hub-caption">Notify this browser about</legend>
						{availableEvents.map((event) => (
							<label className="auth-check" key={event}>
								<input
									type="checkbox"
									checked={selectedEvents.includes(event)}
									onChange={(change) =>
										void toggleEvent(event, change.target.checked)
									}
								/>
								{PUSH_EVENT_LABELS[event]}
							</label>
						))}
					</fieldset>
					<div className="auth-button-row">
						<Button
							type="button"
							variant="outline"
							className="h-11"
							disabled={writesDisabled}
							onClick={() => void test()}
						>
							<Send aria-hidden />
							{busy === "test" ? "Sending…" : "Send test notification"}
						</Button>
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							disabled={writesDisabled}
							onClick={() => void remove()}
						>
							<BellOff aria-hidden />
							{busy === "remove" ? "Turning off…" : "Turn off notifications"}
						</Button>
					</div>
				</>
			) : (
				<Button
					type="button"
					className="h-11"
					disabled={loading || writesDisabled || !availability.supported}
					onClick={() => void enable()}
				>
					<Bell aria-hidden />
					{busy === "enable" ? "Enabling…" : "Enable notifications"}
				</Button>
			)}
			{!record && (
				<details className="hub-caption">
					<summary className="cursor-pointer">Using an iPhone or iPad?</summary>
					<ol className="mt-2 list-decimal space-y-1 pl-5">
						<li>
							Requires iOS or iPadOS 16.4 or later and Ancharr over HTTPS.
						</li>
						<li>In Safari, tap Share, then Add to Home Screen.</li>
						<li>
							Open Ancharr from its Home Screen icon, then tap Enable
							notifications here.
						</li>
					</ol>
					<p className="mt-2">
						A regular Safari tab cannot receive push notifications. In-app
						alerts keep working either way.
					</p>
				</details>
			)}
			{onKeepInAppOnly && !record && (
				<Button
					type="button"
					variant="ghost"
					className="h-11"
					disabled={loading || busy !== undefined}
					onClick={onKeepInAppOnly}
				>
					Keep in-app alerts only
				</Button>
			)}
			{notice && <output className="auth-success">{notice}</output>}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}
