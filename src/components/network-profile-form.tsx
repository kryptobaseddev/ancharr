import { type FormEvent, useState } from "react";
import { type Infer, object, oneOf, string, uuid } from "#/lib/checks";
import { networkProfileCheck } from "#/lib/kb/network-address";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { Details } from "./hub-panels";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { FieldError } from "./onboarding-parts";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const receipt = object({
	job: object({
		id: uuid(),
		planHash: string().length(64),
		status: oneOf(["pending", "succeeded"]),
	}),
});
type Job = Infer<typeof receipt>["job"];
type Field = "zone" | "ingress";

/** First-run form: record the private zone and optional ingress through a reviewed approval. */
export function NetworkProfileSetup({
	recordedZone,
	onSaved,
	onUnauthorized,
}: {
	recordedZone?: string;
	onSaved: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const [values, setValues] = useState({
		zone: recordedZone ?? "",
		ingress: "",
	});
	const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
	const [job, setJob] = useState<Job>();
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const online = useOnlineStatus();
	const writesDisabled = busy || !online;
	const profile = networkProfileCheck.safeParse({
		zone: values.zone,
		...((recordedZone || values.ingress.trim()) && { ingress: values.ingress }),
	});

	async function send(command: unknown) {
		try {
			return receipt.parse(
				await sessionRequest<unknown>("/api/actions", command),
			).job;
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			const status = error instanceof Response ? error.status : 0;
			setMessage(
				status === 409
					? job
						? "The plan expired or the network profile changed. Nothing was saved. Review again."
						: "A different network profile is already recorded. Nothing was changed."
					: job
						? "Could not confirm the result. Check the action journal in Hub AI before retrying."
						: "Unable to prepare this profile. Check the details and your session.",
			);
			setJob(undefined);
		}
	}

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (writesDisabled) return;
		setMessage("");
		if (!profile.success) {
			const next: Partial<Record<Field, string>> = {};
			for (const issue of profile.error.issues)
				next[issue.path[0] as Field] ??= issue.message;
			setErrors(next);
			return;
		}
		setErrors({});
		setBusy(true);
		try {
			if (!job) {
				const pending = await send({
					action: "kb_set_network",
					input: profile.data,
				});
				if (pending?.status === "pending") setJob(pending);
				else if (pending)
					setMessage(
						"This profile is already saved. Check the action journal.",
					);
				return;
			}
			const result = await send({ approve: job.id, planHash: job.planHash });
			if (!result) return;
			setJob(undefined);
			if (
				result.id !== job.id ||
				result.planHash !== job.planHash ||
				result.status !== "succeeded"
			) {
				setMessage(
					"Could not confirm the result. Check the action journal in Hub AI before retrying.",
				);
				return;
			}
			await onSaved();
		} finally {
			setBusy(false);
		}
	}

	const field = (
		name: Field,
		label: string,
		hint: string,
		placeholder: string,
	) => (
		<div className="grid gap-1.5">
			<Label htmlFor={`network-${name}`}>{label}</Label>
			<Input
				id={`network-${name}`}
				name={name}
				value={values[name]}
				placeholder={placeholder}
				autoComplete="off"
				spellCheck={false}
				inputMode={name === "ingress" ? "decimal" : "url"}
				disabled={writesDisabled || !!job}
				aria-invalid={!!errors[name]}
				aria-describedby={`network-${name}-hint network-${name}-error`}
				onChange={(event) => {
					const value = event.currentTarget.value;
					setValues((current) => ({ ...current, [name]: value }));
				}}
			/>
			<p id={`network-${name}-hint`} className="hub-caption">
				{hint}
			</p>
			<FieldError
				id={`network-${name}-error`}
				errors={errors[name] ? [errors[name]] : []}
			/>
		</div>
	);

	return (
		<form className="grid gap-3" onSubmit={submit} noValidate>
			<OfflineReadOnlyNotice message="Network profile changes are disabled while offline." />
			<p className="hub-caption">
				{recordedZone
					? "Add a reverse proxy address to plan private HTTPS routes."
					: "Record your private DNS zone to start planning routes."}{" "}
				This updates inventory only. It leaves DNS, proxies and devices
				unchanged.
			</p>
			{job && profile.success ? (
				<Details
					fields={[
						["Zone", profile.data.zone],
						["Private ingress", profile.data.ingress ?? "Not set"],
					]}
				/>
			) : (
				<>
					{!recordedZone &&
						field(
							"zone",
							"Private zone",
							"The DNS zone your local DNS server answers for.",
							"home.arpa",
						)}
					{field(
						"ingress",
						recordedZone ? "Private ingress" : "Private ingress (optional)",
						"The LAN address of your reverse proxy.",
						"192.168.1.10",
					)}
				</>
			)}
			{message && (
				<p role="alert" className="text-sm text-(--ancharr-warning)">
					{message}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<Button type="submit" disabled={writesDisabled} aria-busy={busy}>
					{busy
						? job
							? "Saving…"
							: "Preparing review…"
						: job
							? "Approve and save"
							: "Review network profile"}
				</Button>
				{job && (
					<Button
						type="button"
						variant="outline"
						disabled={writesDisabled}
						onClick={() => setJob(undefined)}
					>
						Edit
					</Button>
				)}
			</div>
		</form>
	);
}
