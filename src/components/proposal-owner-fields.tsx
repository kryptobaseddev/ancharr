import { type ReactElement, useId } from "react";
import { type Job, showHidden } from "./action-journal";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** What the owner adds while approving. It goes straight to the server, never to the assistant. */
export interface OwnerEntry {
	credential?: { identity?: string; token: string };
	confirm?: { confirmName: string; acknowledgeOwnership: true };
}

/** Read the card once and empty it, so a key never stays in the page. */
export function takeOwnerEntry(form: HTMLFormElement): OwnerEntry {
	const data = new FormData(form);
	const value = (name: string) => String(data.get(name) ?? "");
	const token = value("proposal-key");
	const identity = value("proposal-identity").trim();
	const confirmName = value("proposal-device").trim();
	form.reset();
	return {
		...(token && { credential: { ...(identity && { identity }), token } }),
		...(confirmName && {
			confirm: { confirmName, acknowledgeOwnership: true as const },
		}),
	};
}

/** The secure fields of one approval card. Renders nothing when approving is enough. */
export function ProposalOwnerFields({
	job,
}: {
	job: Job;
}): ReactElement | null {
	const { needs } = job;
	const id = useId();
	if (!needs) return null;
	const required = needs.key === "required";
	// Names and addresses come from records anyone on the network could have shaped.
	const plain = (text = "") => showHidden(text).text;
	const field = (name: string) => `${id}-${name}`;
	return (
		<div className="mb-3 space-y-3">
			{needs.sentTo && (
				<dl className="text-sm">
					<dt className="text-muted-foreground">Address</dt>
					<dd>
						<strong>{plain(needs.sentTo)}</strong>
						{needs.address && ` at ${plain(needs.address)}`}
					</dd>
					<dt className="text-muted-foreground">Recorded there</dt>
					<dd>
						{needs.recorded
							? plain(needs.recorded)
							: "No device you have recorded"}
					</dd>
					{needs.previous && (
						<>
							<dt className="text-muted-foreground">Address until now</dt>
							<dd>{plain(needs.previous)}</dd>
						</>
					)}
				</dl>
			)}
			{needs.key && (
				<>
					<p className="text-sm">
						Ancharr seals this key on the hub and sends it only to{" "}
						<strong>{plain(needs.sentTo)}</strong>
						{needs.address && ` at ${plain(needs.address)}`}. The assistant
						never sees it.
					</p>
					{needs.identity && (
						<div className="space-y-1">
							<Label htmlFor={field("identity")}>User name</Label>
							<Input
								id={field("identity")}
								name="proposal-identity"
								className="h-11"
								autoComplete="off"
								maxLength={256}
								required={required}
							/>
						</div>
					)}
					<div className="space-y-1">
						<Label htmlFor={field("key")}>
							{needs.identity ? "Password" : "Key or password"}
							{!required && " (leave empty to keep it as it is)"}
						</Label>
						<Input
							id={field("key")}
							name="proposal-key"
							type="password"
							className="h-11"
							autoComplete="new-password"
							spellCheck={false}
							maxLength={4096}
							required={required}
						/>
					</div>
				</>
			)}
			{needs.deviceName && (
				<>
					<p className="text-sm">
						This replaces the device's user identity with tag:nas. Removing the
						tag later does not bring the user back.
					</p>
					<div className="space-y-1">
						<Label htmlFor={field("device")}>
							Type {plain(needs.deviceName)} to confirm
						</Label>
						<Input
							id={field("device")}
							name="proposal-device"
							className="h-11"
							autoComplete="off"
							spellCheck={false}
							maxLength={253}
							required
						/>
					</div>
				</>
			)}
		</div>
	);
}
