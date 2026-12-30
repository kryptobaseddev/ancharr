import { useEffect, useRef, useState } from "react";
import { array, boolean, literal, object, oneOf, string } from "#/lib/checks";
import { inScope, isDeviceScanRange, parseRange } from "#/lib/discovery/scope";
import { homeKinds } from "#/lib/discovery/self-description";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	beginPrivateSnapshotRead,
	getActiveSnapshotOwner,
} from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { type SavedScanDevice, savedScanDevices } from "./add-device-plan";
import type { RangeLists } from "./connections";
import { ScanResults } from "./scan-results";
import { refusal, type SetupDevice } from "./setup-agent-client";
import { Button } from "./ui/button";

const scanReply = object({
	partial: boolean(),
	devices: array(
		object({
			ip: string(),
			seenAt: string().optional(),
			knownAs: string().optional(),
			ownName: literal(true).optional(),
			says: object({
				kind: oneOf(homeKinds).optional(),
				product: string().optional(),
			}).optional(),
		}),
	),
});

/** A scan result only fills the form. Saving still goes through the Add Device review. */
export function DeviceDiscovery({
	inventory,
	onSelect,
	onUnauthorized,
	disabled,
	selectedIp,
}: {
	inventory: KnowledgeArchive["inventory"];
	onSelect: (device: SavedScanDevice) => void;
	onUnauthorized: () => void;
	disabled?: boolean;
	selectedIp?: string;
}) {
	const online = useOnlineStatus();
	const [ranges, setRanges] = useState<string[]>([]);
	const [devices, setDevices] = useState<SetupDevice[]>([]);
	const [message, setMessage] = useState("");
	const [pending, setPending] = useState(false);
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	const results = savedScanDevices({ devices }, inventory);

	async function discover(cidr?: string) {
		if (request.current || !online || disabled) return;
		const controller = new AbortController();
		request.current = controller;
		const owner = getActiveSnapshotOwner();
		const startedBy = owner
			? beginPrivateSnapshotRead(owner.userId)
			: undefined;
		setPending(true);
		setMessage(cidr ? `Scanning ${cidr}…` : "Loading approved networks…");
		setDevices([]);
		try {
			if (!cidr) {
				const { approvedRanges } = await sessionRequest<RangeLists>(
					"/api/providers",
					undefined,
					controller.signal,
					startedBy,
				);
				const options = approvedRanges
					.filter(isDeviceScanRange)
					.map((r) => r.cidr);
				setRanges(options);
				setMessage(
					options.length
						? ""
						: "No approved LAN of 256 addresses or fewer. Check approved ranges in Connections or enter the device manually.",
				);
				return;
			}
			const scan = scanReply.parse(
				await sessionRequest<unknown>(
					"/api/ai/settings?agent",
					{ op: "discover-devices", cidr },
					controller.signal,
					startedBy,
				),
			);
			const range = parseRange(cidr);
			if (
				!range ||
				scan.devices.some(
					(d) => !inScope(d.ip, { ranges: [range], excluded: [] }),
				)
			)
				throw new Error("Invalid scan");
			setDevices(scan.devices);
			setMessage(
				`${scan.partial ? "Partial scan" : "Scan complete"} · ${cidr} · ${scan.devices.length} ${scan.devices.length === 1 ? "response" : "responses"}`,
			);
		} catch (error) {
			if (controller.signal.aborted) return;
			if (error instanceof Response && error.status === 401)
				return onUnauthorized();
			setRanges([]);
			setMessage(
				(await refusal(error))?.error ?? "Could not reach the hub. Try again.",
			);
		} finally {
			request.current = null;
			setPending(false);
		}
	}
	return (
		<section aria-labelledby="device-discovery" className="space-y-2">
			<h4 id="device-discovery" className="font-medium">
				Discover devices
			</h4>
			<p className="hub-caption">
				Scan one approved LAN. Nothing is saved until you review and confirm a
				device.
			</p>
			{ranges.length ? (
				ranges.map((cidr) => (
					<Button
						key={cidr}
						type="button"
						variant="outline"
						className="h-11 w-full"
						disabled={disabled || !online || pending}
						onClick={() => discover(cidr)}
					>
						Scan {cidr}
					</Button>
				))
			) : (
				<Button
					type="button"
					variant="outline"
					className="h-11 w-full"
					disabled={disabled || !online || pending}
					onClick={() => discover()}
				>
					Show approved LANs
				</Button>
			)}
			{pending && (
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						request.current?.abort();
						setMessage("Request cancelled.");
					}}
				>
					Cancel request
				</Button>
			)}
			<output className="block hub-caption">
				{message}
				{devices.length > 0 &&
					!results.length &&
					" · All devices already recorded."}
			</output>
			{results.length > 0 && (
				<ScanResults
					devices={results}
					onSelect={onSelect}
					disabled={disabled || !online}
					selectedIp={selectedIp}
				/>
			)}
		</section>
	);
}
