/** Only explicitly configured downloader drivers with documented per-transfer pause/resume APIs. */
export const SUPPORTED_DOWNLOAD_DRIVERS = ["sabnzbd", "nzbget"] as const;
export type SupportedDownloadDriver =
	(typeof SUPPORTED_DOWNLOAD_DRIVERS)[number];
export type DownloadOperation = "pause" | "resume";
export type DownloadTransferState = "paused" | "pausable" | "other";

const MAX_NZBID = 2_147_483_647;
const SABNZBD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const NZBGET_ID_PATTERN = /^[1-9]\d{0,9}$/;

const PAUSABLE_STATUSES: Record<
	SupportedDownloadDriver,
	ReadonlySet<string>
> = {
	sabnzbd: new Set([
		"downloading",
		"queued",
		"grabbing",
		"fetching",
		"propagating",
	]),
	nzbget: new Set(["downloading", "queued", "fetching"]),
};

export function isSupportedDownloadDriver(
	driver: string,
): driver is SupportedDownloadDriver {
	return driver === "sabnzbd" || driver === "nzbget";
}

export function isValidTransferId(
	driver: SupportedDownloadDriver,
	transferId: string,
): boolean {
	if (driver === "sabnzbd") return SABNZBD_ID_PATTERN.test(transferId);
	if (!NZBGET_ID_PATTERN.test(transferId)) return false;
	const numeric = Number(transferId);
	return Number.isSafeInteger(numeric) && numeric >= 1 && numeric <= MAX_NZBID;
}

/** Extract the raw downloader transfer ID (SABnzbd nzo_id or NZBGet NZBID) from a reading item ID. */
export function extractDownloadTransferId(
	driver: string,
	itemId: string,
): string | null {
	if (!isSupportedDownloadDriver(driver)) return null;
	const prefix = `${driver}:transfer:`;
	if (!itemId.startsWith(prefix)) return null;
	const id = itemId.slice(prefix.length).trim();
	if (!id) return null;
	return isValidTransferId(driver, id) ? id : null;
}

/** Driver-specific pause/resume classification shared verbatim by server validation and UI controls. */
export function classifyTransferStatus(
	driver: SupportedDownloadDriver,
	status: string,
): DownloadTransferState {
	const normalized = status.trim().toLowerCase().replaceAll("_", " ");
	if (normalized === "paused") return "paused";
	if (PAUSABLE_STATUSES[driver].has(normalized)) return "pausable";
	return "other";
}

export function supportedOperationsFor(
	state: DownloadTransferState,
): DownloadOperation[] {
	if (state === "pausable") return ["pause"];
	if (state === "paused") return ["resume"];
	return [];
}
