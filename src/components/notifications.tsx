import { AlertCircle, Bell, CheckCircle2 } from "lucide-react";
import { useOnlineStatus } from "#/lib/offline-status";
import {
	certificateWarnDays,
	defaultRoutineOptions,
	type Severity,
	sortFindings,
} from "#/lib/routines/catalog";
import {
	type BriefingFinding,
	emptyBriefingText,
	friendlySource,
	relativeTime,
} from "./briefing";
import {
	canAccessPage,
	type DesktopPage,
	type NavAccess,
	PAGE_LABELS,
} from "./hub-navigation";
import { PushSettings } from "./push-settings";
import type { useRoutines } from "./routines";
import { Button } from "./ui/button";

const severityLabel: Record<Severity, string> = {
	critical: "Critical",
	warning: "Warning",
	info: "Note",
};

type Activity = {
	key: string;
	severity: Severity;
	title: string;
	detail: string;
	firstSeen?: string;
	page: DesktopPage;
	acknowledged?: boolean;
};

function handlingPage(finding: BriefingFinding): DesktopPage {
	// A check that could not run is about the routines, whichever one it was.
	if (finding.subject.id === "ancharr-checks") return "routines";
	if (finding.routine === "inventory-drift") return "containers";
	if (finding.routine === "stalled-downloads") return "downloads";
	if (finding.routine === "pending-approvals") return "ai";
	if (
		finding.routine === "inventory-hygiene" ||
		finding.routine === "knowledge-upkeep"
	)
		return "knowledge";
	if (finding.routine === "network-scan") return "network";
	if (finding.routine === "device-check") {
		if (finding.subject.type === "host") return "devices";
		if (finding.subject.type === "service") return "services";
	}
	return "connections";
}

function cadence(minutes: number): string {
	if (minutes === 60) return "Every hour";
	if (minutes === 1440) return "Every day";
	if (minutes % 60 === 0) return `Every ${minutes / 60} hours`;
	return `Every ${minutes} minutes`;
}

function FirstSeen({ at }: { at?: string }) {
	if (!at || !Number.isFinite(Date.parse(at)))
		return <p className="notification-time">First seen time not recorded</p>;
	return (
		<p className="notification-time">
			First seen <time dateTime={at}>{relativeTime(at)}</time>
		</p>
	);
}

export function NotificationCenter({
	model,
	sample,
	access,
	onNavigate,
	onClose,
}: {
	model: Pick<ReturnType<typeof useRoutines>, "data" | "failed">;
	sample: boolean;
	access: NavAccess;
	onNavigate: (page: DesktopPage) => void;
	onClose: () => void;
}) {
	const online = useOnlineStatus();
	const data = model.data;
	const findings = sortFindings(
		(data?.briefing.findings ?? []).map(
			(item): Activity => ({
				key: item.fingerprint,
				severity: item.severity,
				title: item.title,
				detail: item.detail,
				firstSeen: item.firstSeen,
				page: handlingPage(item),
				acknowledged: item.acknowledged,
			}),
		),
	);
	const storage = data?.briefing.storage ?? [];

	return (
		<div className="notification-center">
			{sample && (
				<output className="notification-state">
					Sample activity · Example records only. First-seen times are not
					retained. No checks or push messages are sent.
				</output>
			)}
			{!sample && !online && (
				<output className="notification-state">
					Offline ·{" "}
					{data
						? "Showing the last loaded activity."
						: "Notification activity will load when you reconnect."}
				</output>
			)}
			{!sample && online && data && model.failed && (
				<p role="alert" className="notification-state">
					Could not refresh · Showing the last loaded activity.
				</p>
			)}
			{!sample && data && !data.canManage && (
				<output className="notification-state">
					Member access · Findings and rule settings are read-only. An
					administrator can change rules.
				</output>
			)}
			{/* Before the lists, which can be long, so a phone reaches push setup first. */}
			<section
				className="notification-section"
				aria-labelledby="notification-device"
			>
				<h2 id="notification-device" className="hub-heading">
					This device
				</h2>
				<div className="notification-device-state">
					<CheckCircle2 aria-hidden />
					<div>
						<strong>In-app activity</strong>
						<p className="hub-caption">Always on</p>
					</div>
				</div>
				{sample && (
					<>
						<div className="notification-device-state">
							<Bell aria-hidden />
							<div>
								<strong>Push alerts</strong>
								<p className="hub-caption">
									Enable push from your private hub on this device.
								</p>
							</div>
						</div>
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							onClick={onClose}
						>
							Keep in-app alerts only
						</Button>
					</>
				)}
			</section>
			{!sample && (
				<PushSettings
					isAdmin={!access.sample && access.signedIn && access.isAdmin}
					onKeepInAppOnly={onClose}
				/>
			)}
			<section
				className="notification-section"
				aria-labelledby="notification-activity"
			>
				<h2 id="notification-activity" className="hub-heading">
					Open findings
				</h2>
				{/* Says when checks are not running, whatever is still open below. */}
				{data && <p className="hub-caption">{data.briefing.headline}</p>}
				{!data ? (
					<p
						className="notification-empty"
						role={model.failed && online ? "alert" : "status"}
						aria-busy={!model.failed && online}
					>
						{!online
							? "Reconnect to load notification activity."
							: model.failed
								? "Notification activity could not load. Refresh to try again."
								: "Loading notification activity…"}
					</p>
				) : (
					<>
						{findings.length ? (
							<ul className="notification-warnings" aria-label="Open findings">
								{findings.map((item) => {
									const page = canAccessPage(item.page, access)
										? item.page
										: "routines";
									return (
										<li key={item.key} data-severity={item.severity}>
											<AlertCircle aria-hidden className="size-5 shrink-0" />
											<div className="min-w-0 flex-1">
												<p
													className={`notification-severity notification-severity-${item.severity}`}
												>
													{severityLabel[item.severity]}
													{item.acknowledged && " · Acknowledged"}
												</p>
												<strong>{item.title}</strong>
												{item.detail && (
													<p className="hub-caption">{item.detail}</p>
												)}
												<FirstSeen at={item.firstSeen} />
												<button
													type="button"
													className="hub-link notification-open"
													aria-label={`Open ${PAGE_LABELS[page]}: ${item.title}`}
													onClick={() => {
														onClose();
														onNavigate(page);
													}}
												>
													Open {PAGE_LABELS[page]}
												</button>
											</div>
										</li>
									);
								})}
							</ul>
						) : (
							!storage.length &&
							data.briefing.status !== "unchecked" && (
								<p className="notification-empty">
									<CheckCircle2 aria-hidden className="size-5 shrink-0" />
									{emptyBriefingText(data.briefing)}
								</p>
							)
						)}
						{storage.length > 0 && (
							<div className="notification-storage">
								<h3 className="hub-heading">Current storage notices</h3>
								<ul aria-label="Current storage notices">
									{storage.map((text) => (
										<li key={text}>
											<AlertCircle aria-hidden className="size-5 shrink-0" />
											<div className="min-w-0 flex-1">
												<p>{friendlySource(text)}</p>
												<button
													type="button"
													className="hub-link notification-open"
													aria-label={`Open Overview: ${text}`}
													onClick={() => {
														onClose();
														onNavigate("overview");
													}}
												>
													Open Overview
												</button>
											</div>
										</li>
									))}
								</ul>
							</div>
						)}
					</>
				)}
			</section>
			{data && (
				<section
					className="notification-section"
					aria-labelledby="notification-rules"
				>
					<h2 id="notification-rules" className="hub-heading">
						Alert rules
					</h2>
					<p className="hub-caption">
						Enabled routines raise in-app findings on their saved cadence.
					</p>
					<ul className="notification-rules" aria-label="Alert rules">
						{data.routines.map((routine) => (
							<li key={routine.id}>
								<div className="min-w-0">
									<strong>{routine.title}</strong>
									{routine.id === "connection-health" && (
										<p className="hub-caption">
											Failed connections and reported service problems
										</p>
									)}
									{routine.id === "storage-capacity" && (
										<p className="hub-caption">
											Warning at {defaultRoutineOptions.storageWarnPercent}% ·
											Critical at {defaultRoutineOptions.storageCriticalPercent}
											%
										</p>
									)}
									{routine.id === "device-check" && (
										<p className="hub-caption">
											Certificate of a connection:{" "}
											{certificateWarnDays.unrenewed} days before it ends, or{" "}
											{certificateWarnDays.renewed} days if it was renewed
											before
										</p>
									)}
								</div>
								<p className="notification-cadence">
									{routine.enabled ? cadence(routine.intervalMinutes) : "Off"}
								</p>
							</li>
						))}
					</ul>
				</section>
			)}
			{!sample && (
				<Button type="button" className="h-12 w-full" onClick={onClose}>
					Done
				</Button>
			)}
		</div>
	);
}
