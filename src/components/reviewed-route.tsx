import type { ReactNode } from "react";
import type { Provider } from "#/lib/adapters/providers";
import { type Infer, object, positiveInt, string } from "#/lib/checks";
import { SessionChangedError, sessionRequest } from "#/lib/owner-request";
import {
	type DeviceReceipt,
	OLD,
	recordRoute,
	routeParts,
	type ServiceReceipt,
} from "./device-receipt";
import {
	approvalCommand,
	parseApprovalResponse,
	parseRouteJobResponse,
	parseRoutePreviewResponse,
	previewCommand,
	provisionCommand,
	type RouteInput,
	type RoutePhase,
	type RoutePreview,
	type RouteTarget,
	routeErrorMessage,
	routeInputSchema,
	routeSucceeded,
} from "./route-setup-plan";

const actionsPath = "/api/actions";
const picked = object({ id: positiveInt(2_147_483_647), name: string() });
const suggestionSchema = object({
	dns: object({ id: string(), name: string() }).optional(),
	https: object({
		providerId: string(),
		name: string(),
		address: string(),
		certificate: picked,
		accessList: picked,
	}).optional(),
	problem: string().optional(),
});
export type RouteSuggestion = Infer<typeof suggestionSchema>;

/** Which offered parts the owner wants. */
export interface RouteWish {
	name: boolean;
	https: boolean;
}

/**
 * Both parts, until a box is cleared. Without HTTPS the name starts cleared: it would point at the
 * device, and the server never changes that record to the proxy later.
 */
export const firstWish = (offered?: RouteSuggestion): RouteWish => ({
	name: Boolean(offered?.https),
	https: true,
});

/** What the server can set up for this name without another choice. Changes nothing. */
export async function suggestRoute(label: string): Promise<RouteSuggestion> {
	try {
		return object({ suggestion: suggestionSchema }).parse(
			await sessionRequest<unknown>(actionsPath, {
				routeSuggestion: { label: label.toLowerCase() },
			}),
		).suggestion;
	} catch {
		// The save itself reports a lost session.
		return {
			problem: "Your DNS and proxy connections could not be read just now.",
		};
	}
}

/** The route as the review shows it. The server's own plan must say exactly this. */
export interface ReviewedRoute {
	input: RouteInput;
	fqdn: string;
	recordIp: string;
	upstream: string;
}

export function reviewedRoute(
	target: RouteTarget,
	at: { label: string; fqdn: string; ip: string; upstream: string },
	{ dns, https }: RouteSuggestion = {},
	wish: RouteWish,
): ReviewedRoute | undefined {
	if (!dns || !wish.name) return;
	const proxy = wish.https ? https : undefined;
	return {
		input: {
			...target,
			label: at.label.toLowerCase(),
			dnsProviderId: dns.id,
			...(proxy && {
				proxy: {
					providerId: proxy.providerId,
					accessListId: proxy.accessList.id,
					certificateId: proxy.certificate.id,
				},
			}),
		},
		fqdn: at.fqdn,
		recordIp: proxy?.address ?? at.ip,
		upstream: at.upstream,
	};
}

/** Why the server's plan may not run on the approval the owner gave, or undefined. */
function planProblem(
	preview: RoutePreview,
	reviewed: ReviewedRoute,
): string | undefined {
	if (
		preview.fqdn !== reviewed.fqdn ||
		preview.recordIp !== reviewed.recordIp ||
		preview.upstream !== reviewed.upstream ||
		JSON.stringify(routeInputSchema.parse(preview.input)) !==
			JSON.stringify(routeInputSchema.parse(reviewed.input))
	)
		return "The server's plan is not what you reviewed. Nothing was changed. Review it again.";
	if (!preview.canApply)
		return `Nothing was changed: ${preview.reason ?? "this route cannot be applied"}`;
}

const signedOut = (phase: RoutePhase) =>
	phase === "approve"
		? "Your sign-in ended before the server answered. Check the action journal in Hub AI before trying again."
		: "Your sign-in ended before this was approved. Nothing was changed.";

/**
 * Carries out a route the owner approved in the review: the server previews it, stores the exact
 * plan and applies it once. It stops at the first difference or refusal and never repeats a step.
 * "done" only when the server confirmed the route; "signed-out" when nothing more may be sent.
 */
export async function runReviewedRoute<
	R extends DeviceReceipt | ServiceReceipt,
>(
	reviewed: ReviewedRoute,
	record: (update: (was: R) => R) => void,
	onUnauthorized: () => void,
): Promise<"done" | "stopped" | "signed-out"> {
	let phase: RoutePhase = "preview";
	let preview: RoutePreview | undefined;
	try {
		const plan = parseRoutePreviewResponse(
			await sessionRequest<unknown>(
				actionsPath,
				previewCommand(reviewed.input),
			),
		);
		preview = plan;
		const problem = planProblem(plan, reviewed);
		if (problem) {
			record((was) => ({
				...was,
				...routeParts(Boolean(reviewed.input.proxy), problem),
			}));
			return "stopped";
		}
		phase = "provision";
		const job = parseRouteJobResponse(
			await sessionRequest<unknown>(actionsPath, provisionCommand(plan)),
		);
		phase = "approve";
		record((was) => recordRoute(was, plan, undefined));
		const done = parseApprovalResponse(
			await sessionRequest<unknown>(actionsPath, approvalCommand(job)),
			job,
		);
		record((was) => recordRoute(was, plan, done));
		return routeSucceeded(done) ? "done" : "stopped";
	} catch (error) {
		const expired = error instanceof Response && error.status === 401;
		const ended = expired || error instanceof SessionChangedError;
		const message = ended ? signedOut(phase) : routeErrorMessage(phase, error);
		record((was) =>
			preview && phase === "approve"
				? recordRoute(was, preview, message)
				: { ...was, ...routeParts(Boolean(reviewed.input.proxy), message) },
		);
		if (expired) onUnauthorized();
		return ended ? "signed-out" : "stopped";
	}
}

/** Saved connections whose last check failed, is missing or is old: worth one check after saving. */
export const needsCheck = (providers: Provider[], now = Date.now()) =>
	providers.filter(
		({ reading }) =>
			!reading?.ok || !(now - Date.parse(reading.checkedAt) <= OLD),
	);

/**
 * The parts that the review's one button sets up after saving, each with its exact effect. Without a
 * suggestion no name was asked for, and only the monitoring line applies.
 */
export function RouteWishes({
	fqdn,
	ip,
	upstream,
	suggestion = {},
	wish,
	onChange,
	disabled,
	children,
}: {
	fqdn: string;
	ip: string;
	upstream: string;
	suggestion?: RouteSuggestion;
	wish: RouteWish;
	onChange: (wish: RouteWish) => void;
	/** While saving, the choice is already sent. */
	disabled?: boolean;
	/** The monitoring line. */
	children?: ReactNode;
}) {
	const { dns, https, problem } = suggestion;
	const secured = wish.name && wish.https && https;
	return (
		<section aria-labelledby="route-wishes" className="space-y-3">
			<h4 id="route-wishes" className="font-medium">
				Set up after saving
			</h4>
			{dns && (
				<label className="flex min-h-11 items-start gap-3 text-sm">
					<input
						type="checkbox"
						className="mt-1 size-4 shrink-0"
						checked={wish.name}
						disabled={disabled}
						onChange={(event) =>
							onChange({ ...wish, name: event.target.checked })
						}
					/>
					<span className="min-w-0 wrap-anywhere">
						<span className="block font-medium">Private name {fqdn}</span>
						<span className="hub-caption block">
							{`${dns.name} gets the record ${fqdn} → ${secured ? `${secured.address}, your proxy` : ip}.`}
							{!secured &&
								" This is without HTTPS. To add HTTPS later, you first remove this record there, because the name must then point to your proxy."}
						</span>
					</span>
				</label>
			)}
			{dns && https && (
				<label className="flex min-h-11 items-start gap-3 text-sm">
					<input
						type="checkbox"
						className="mt-1 size-4 shrink-0"
						checked={wish.name && wish.https}
						disabled={disabled || !wish.name}
						onChange={(event) =>
							onChange({ ...wish, https: event.target.checked })
						}
					/>
					<span className="min-w-0 wrap-anywhere">
						<span className="block font-medium">Secure connection (HTTPS)</span>
						<span className="hub-caption block">
							{`${https.name} forwards https://${fqdn} to ${upstream}, with certificate "${https.certificate.name}" and access list "${https.accessList.name}".`}
							{!wish.name && " Needs the private name."}
						</span>
					</span>
				</label>
			)}
			{problem && (
				<p className="text-sm text-(--ancharr-warning)">
					{dns ? "No HTTPS yet. " : "No private name yet. "}
					{problem} You can set up the name and HTTPS together after saving.
				</p>
			)}
			{!dns && !problem && (
				<p className="hub-caption">Reached by {ip}, without a name or HTTPS.</p>
			)}
			{children}
			{dns && (
				<p className="hub-caption">
					The server checks each step again before it changes anything, and
					stops if it differs from this review. A Tailscale tag stays a separate
					approval.
				</p>
			)}
		</section>
	);
}
