import { Server } from "lucide-react";
import type { SavedScanDevice } from "./add-device-plan";
import { deviceCategory, useDeviceFilter } from "./device-filter";

/** Results stay provisional until the user reviews and saves one. */
export function ScanResults({
	devices,
	onSelect,
	disabled = false,
	selectedIp,
}: {
	devices: SavedScanDevice[];
	onSelect: (device: SavedScanDevice) => void;
	disabled?: boolean;
	selectedIp?: string;
}) {
	const { filtered, controls } = useDeviceFilter(
		devices.map((device) => ({
			...device,
			role: device.likelyType,
		})),
		{ scope: devices[0]?.fresh ? "LAN scan results" : "saved scan results" },
	);
	return (
		<>
			{controls}
			{filtered.length === 0 && (
				<p className="hub-caption">No scan results match these filters.</p>
			)}
			{filtered.map((device) => (
				<button
					key={device.ip}
					type="button"
					aria-pressed={selectedIp === device.ip}
					className="hub-row w-full"
					disabled={disabled}
					onClick={() => onSelect(device)}
				>
					<span className="hub-icon text-primary">
						<Server aria-hidden />
					</span>
					<span className="min-w-0 wrap-anywhere">
						{device.name || "Name not reported"}
						<span className="hub-caption block">
							{device.ip} · {device.likelyType}
						</span>
						<span className="hub-caption block">
							{device.fresh ? "LAN scan" : "Saved scan"} ·{" "}
							{deviceCategory(device.role)}
						</span>
						<span className="hub-caption block">
							Confidence ·{" "}
							{device.says?.kind ? "Self-reported, unverified" : "Unknown"}
						</span>
						{device.seenAt && (
							<span className="hub-caption block">
								Seen {new Date(device.seenAt).toLocaleString()}
							</span>
						)}
						<span className="text-sm text-primary">Review device</span>
					</span>
				</button>
			))}
		</>
	);
}
