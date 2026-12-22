import { AlertCircle, CheckCircle2 } from "lucide-react";
import { PUSH_EVENT_LABELS, PUSH_EVENTS } from "#/lib/push";
import type { HubHost } from "./hub-data";
import { PushSettings } from "./push-settings";

export function NotificationCenter({
	warnings,
	onClose,
}: {
	warnings: Pick<HubHost, "id" | "name">[];
	onClose: () => void;
}) {
	return (
		<div className="notification-center">
			<section
				className="notification-section"
				aria-labelledby="notification-activity"
			>
				<h2 id="notification-activity" className="hub-heading">
					Recorded device warnings
				</h2>
				{warnings.length ? (
					<ul className="notification-warnings" aria-label="Recorded warnings">
						{warnings.map((warning) => (
							<li key={warning.id}>
								<AlertCircle aria-hidden className="size-5 shrink-0" />
								<strong>{warning.name}</strong>
							</li>
						))}
					</ul>
				) : (
					<p className="notification-empty">
						<CheckCircle2 aria-hidden className="size-5 shrink-0" />
						No recorded device warnings.
					</p>
				)}
			</section>
			<section
				className="notification-section"
				aria-labelledby="notification-events"
			>
				<h2 id="notification-events" className="hub-heading">
					Supported push events
				</h2>
				<ul className="notification-events">
					{PUSH_EVENTS.map((event) => (
						<li key={event}>{PUSH_EVENT_LABELS[event]}</li>
					))}
				</ul>
			</section>
			<PushSettings onKeepInAppOnly={onClose} />
		</div>
	);
}
