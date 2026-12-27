import {
	formatSnapshotTimestamp,
	usePrivateOfflineSnapshot,
} from "#/lib/offline-snapshot";
import { OFFLINE_WRITE_MESSAGE, useOnlineStatus } from "#/lib/offline-status";

/** Consistent inline status notice shown by write surfaces when the browser is offline. */
export function OfflineReadOnlyNotice({
	message = OFFLINE_WRITE_MESSAGE,
	className = "rounded-md border border-(--ancharr-warning)/40 bg-(--ancharr-warning)/10 px-3 py-2 text-sm text-(--ancharr-warning)",
}: {
	message?: string;
	className?: string;
}) {
	const online = useOnlineStatus();
	const snapshot = usePrivateOfflineSnapshot();
	if (online) return null;
	const stamp = snapshot
		? formatSnapshotTimestamp(snapshot.capturedAt)
		: undefined;
	return (
		<output className={`block ${className}`} data-offline-readonly="true">
			<strong>Offline · Read-only.</strong> {message}
			{stamp ? (
				<>
					{" "}
					Showing saved snapshot from{" "}
					<time dateTime={snapshot?.capturedAt}>{stamp.label}</time>.
				</>
			) : null}
		</output>
	);
}
