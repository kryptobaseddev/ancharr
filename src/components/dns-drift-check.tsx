import { type FormEvent, useState } from "react";
import {
	type DnsDriftInput,
	type DnsDriftResult,
	dnsDriftInputSchema,
	dnsDriftMessage,
	dnsDriftResponseSchema,
} from "#/lib/dns-drift";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { Details } from "./hub-panels";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { FieldError } from "./onboarding-parts";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const labels: Record<DnsDriftResult["state"], string> = {
	match: "Match",
	drift: "DNS drift",
	unavailable: "Unavailable",
	stale: "Stale observation",
};

type Field = keyof DnsDriftInput;
const fieldOrder = ["hostname", "source", "updater"] as const;

function failureMessage(error: unknown): string {
	switch (error instanceof Response ? error.status : 0) {
		case 400:
			return "The hub did not accept an entry. Review the entries and try again.";
		case 403:
			return "Only an administrator can run this check.";
		case 409:
			return "Another organization is open now. Reload this page.";
		case 429:
			return "Too many checks in a short time. Wait a minute and try again.";
		default:
			return "The hub could not do the check. Try again.";
	}
}

/** One credential-free, owner-initiated comparison; inputs and results remain in component memory. */
export function DnsDriftCheck({
	onUnauthorized,
}: {
	onUnauthorized: () => void;
}) {
	const [values, setValues] = useState<DnsDriftInput>({
		hostname: "",
		source: "",
		updater: "",
	});
	const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
	const [result, setResult] = useState<DnsDriftResult>();
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState(false);
	const online = useOnlineStatus();
	// Busy fields stay focusable, so Enter does not drop the keyboard focus.
	const unavailable = busy || !online;

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (unavailable) return;
		const parsed = dnsDriftInputSchema.safeParse(values);
		if (!parsed.success) {
			const next: Partial<Record<Field, string>> = {};
			for (const issue of parsed.error.issues)
				next[issue.path[0] as Field] ??= issue.message;
			setErrors(next);
			setResult(undefined);
			const first = fieldOrder.find((name) => next[name]);
			const entry = first && event.currentTarget.elements.namedItem(first);
			if (entry instanceof HTMLElement) entry.focus();
			return;
		}
		setErrors({});
		setMessage("");
		setBusy(true);
		try {
			const response = await sessionRequest<unknown>(
				"/api/dns-drift",
				parsed.data,
			);
			setResult(dnsDriftResponseSchema.parse(response).result);
		} catch (error) {
			setResult(undefined);
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			setMessage(failureMessage(error));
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
			<Label htmlFor={`dns-drift-${name}`}>{label}</Label>
			<Input
				id={`dns-drift-${name}`}
				name={name}
				value={values[name]}
				placeholder={placeholder}
				autoComplete="off"
				spellCheck={false}
				className="h-11"
				disabled={!online}
				readOnly={busy}
				aria-invalid={!!errors[name]}
				aria-describedby={`dns-drift-${name}-hint dns-drift-${name}-error`}
				onChange={(event) => {
					const value = event.currentTarget.value;
					setValues((current) => ({ ...current, [name]: value }));
					setErrors((current) => ({ ...current, [name]: undefined }));
					setResult(undefined);
				}}
			/>
			<p id={`dns-drift-${name}-hint`} className="hub-caption">
				{hint}
			</p>
			<FieldError
				id={`dns-drift-${name}-error`}
				errors={errors[name] ? [errors[name]] : []}
			/>
		</div>
	);

	return (
		<div className="grid gap-3 border-t pt-4">
			<h3 className="hub-heading">Dynamic DNS drift</h3>
			<p className="hub-caption">
				Manual and informational only. The check reads your observation source
				and DNS once. It saves no settings and changes no DNS records or
				updaters.
			</p>
			<OfflineReadOnlyNotice message="Dynamic DNS checks are disabled while offline." />
			<form className="grid gap-3" onSubmit={submit} noValidate>
				{field(
					"hostname",
					"Public hostname",
					"The dynamic DNS name to resolve.",
					"home.example.invalid",
				)}
				{field(
					"source",
					"Observation source URL",
					"A credential-free public HTTP(S) URL returning only address and observedAt in JSON. A router page or a plain “what is my IP” service does not work. Local or private targets, redirects, queries, fragments and URL credentials are rejected.",
					"https://updater.example.invalid/public-address",
				)}
				{field(
					"updater",
					"Configured updater",
					"The existing updater to inspect if this check reports drift.",
					"Router DDNS client",
				)}
				{message && (
					<p role="alert" className="text-sm text-(--ancharr-warning)">
						{message}
					</p>
				)}
				<div>
					<Button
						type="submit"
						className="h-11"
						disabled={!online}
						aria-disabled={unavailable}
						aria-busy={busy}
					>
						{busy ? "Checking…" : "Check DNS drift"}
					</Button>
				</div>
			</form>
			{result && (
				<output className="grid gap-3" data-dns-drift={result.state}>
					<strong
						className={
							result.state === "match" ? "hub-status" : "hub-status warn"
						}
					>
						{labels[result.state]}
					</strong>
					<p className="text-sm">{dnsDriftMessage(result)}</p>
					<Details
						fields={[
							["Hostname", result.hostname],
							[
								"Observed public address",
								result.observedAddress ?? "Unavailable",
							],
							[
								"DNS addresses",
								result.dnsAddresses.join(", ") || "Unavailable",
							],
							["Observation source", result.observationSource],
							[
								"Observed at",
								result.observedAt ? (
									<time key="observed-at" dateTime={result.observedAt}>
										{new Date(result.observedAt).toLocaleString()}
									</time>
								) : (
									"Unavailable"
								),
							],
							[
								"DNS checked at",
								<time key="dns-checked-at" dateTime={result.dnsCheckedAt}>
									{new Date(result.dnsCheckedAt).toLocaleString()}
								</time>,
							],
							["Configured updater", result.updater],
						]}
					/>
				</output>
			)}
		</div>
	);
}
