import { sqlite } from "#/db";
import { ActionFailure } from "#/lib/actions/journal.server";
import {
	type PrivateRouteDeps,
	previewPrivateRoute,
	privateRouteChoices,
	proposePrivateRoute,
	type RouteChoices,
} from "#/lib/actions/private-route.server";
import {
	previewTailscaleTag,
	proposeTailscaleTag,
	TAILSCALE_TAG_ACTION,
	type TailscaleTagDeps,
	tailscaleTaggingEnabled,
} from "#/lib/actions/tailscale-tag.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { coversName } from "#/lib/adapters/route-providers.server";
import { readKnowledgeSnapshotFromDb } from "#/lib/kb/engine.server";
import { assertSafeKnowledge } from "#/lib/kb/knowledge-safety";
import { approveAs } from "#/lib/mcp/tools";
import {
	type ActingOwner,
	type OwnerProof,
	takeProof,
} from "#/lib/owner-proof.server";
import { routeRefusal } from "#/lib/topology/propose";
import { inScope } from "./scope";
import { isAdministrator } from "./starter.server";
import {
	appendEvent,
	claimPlanItem,
	listPlans,
	planHash,
	readRun,
	setPlanChoice,
	setPlanJob,
	setPlanOptions,
	setPlanPreview,
	setPlanReason,
	setPlanStatus,
	updatePlanRequest,
	upsertPlan,
	upsertWork,
} from "./store.server";
import { topologyInput } from "./topology.server";
import type {
	ExternalPlanItem,
	PlanChoice,
	PlanChosen,
	PlanOptions,
} from "./types";

/**
 * External changes as one plan the owner approves once. Each item is the exact input of an
 * existing journaled action (provision_private_route, tag_tailscale_nas); its before and after
 * come from that action's own preview. The ids it needs (DNS server, proxy, access list,
 * certificate, Tailscale device) are preselected by the server where one clearly fits and are
 * otherwise picked by the owner on the card; the model never supplies them. An item is a manual
 * step only when no existing action supports that system, and then it names the exact values.
 */

export const ROUTE_ACTION = "provision_private_route";
export const TAG_ACTION = TAILSCALE_TAG_ACTION;

const fixed = {
	stale: "The preview changed before it ran. Nothing was changed.",
	failed: "The change did not apply. Check Activity for details.",
	refused: "The other system refused the change.",
	name: "The typed name does not match the device name.",
	unverified:
		"Ancharr could not confirm the outcome. Check the other system before trying again.",
} as const;

export class ToolRefusal extends Error {}

export type PlanRequest =
	| {
			system: "dns" | "proxy";
			targetType: "host" | "service";
			targetId: string;
			label: string;
	  }
	| { system: "tailscale"; hostId: string };

/**
 * Whether setup may propose a route to this target: null if it may, otherwise the reason to show
 * the owner as it is. The topology rules decide from this run's scans and the current readings.
 * Checked when the item is added and again at approval.
 */
export function routeRefused(
	runId: string,
	target: { type: "host" | "service"; id: string },
): string | null {
	return routeRefusal(topologyInput(runId), target);
}

/** Network text for the card: no control characters, capped, and never anything that looks like a key. */
function label(value: string, max = 120): PlanChoice["label"] {
	const text = [...value]
		.map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
		.join("")
		.trim()
		.slice(0, max);
	try {
		assertSafeKnowledge(text);
		return { untrusted: true, text: text || "(no name)" };
	} catch {
		return { untrusted: true, text: "(name hidden)" };
	}
}

/** Choices for the card; entries that read the same also show their id. */
function choices<T extends string | number>(
	entries: { id: T; name: string }[],
): PlanChoice<T>[] {
	const shown = entries.map((e) => ({ id: e.id, label: label(e.name) }));
	return shown.map((c) =>
		shown.filter((o) => o.label.text === c.label.text).length > 1
			? { ...c, label: { ...c.label, text: `${c.label.text} (id ${c.id})` } }
			: c,
	);
}

function zoneName(): string | null {
	const zone = (
		readKnowledgeSnapshotFromDb().network?.domain ?? ""
	).toLowerCase();
	return zone || null;
}

/** Add one item; the target must be recorded and in scope. */
export function planExternal(
	runId: string,
	request: PlanRequest,
): { planItem: string; status: ExternalPlanItem["status"] } {
	const run = readRun(runId);
	if (!run) throw new ToolRefusal("Unknown run.");
	const snapshot = readKnowledgeSnapshotFromDb();
	const done = (item: ExternalPlanItem) => ({
		planItem: item.id,
		status: item.status,
	});
	if (request.system === "tailscale") {
		const host = snapshot.hosts.find((h) => h.id === request.hostId);
		if (!host || !inScope(run.scope.ranges, host.ip))
			throw new ToolRefusal("Unknown host inside the consented scope.");
		const key = `tailscale:${host.id}`;
		const summary = `Tag host ${host.id} as the NAS in Tailscale (tag:nas)`;
		const connections = listPublicProviders().filter(
			(p) => p.driver === "tailscale",
		);
		if (!connections.length || !tailscaleTaggingEnabled())
			return done(
				upsertPlan(runId, key, {
					system: "tailscale",
					summary,
					action: null,
					input: { hostId: host.id },
					status: "manual",
					after: { device: host.name, address: host.ip, tag: "tag:nas" },
					reason: `In the Tailscale admin console, give the device of ${host.id} (${host.ip}) the tag tag:nas.`,
				}),
			);
		return done(
			upsertPlan(runId, key, {
				system: "tailscale",
				summary,
				action: TAG_ACTION,
				input: { hostId: host.id },
			}),
		);
	}
	const target =
		request.targetType === "host"
			? snapshot.hosts.find((h) => h.id === request.targetId)
			: snapshot.services.find((s) => s.id === request.targetId);
	if (!target || !inScope(run.scope.ranges, target.ip))
		throw new ToolRefusal(
			"The target must be a recorded host or service inside the consented scope.",
		);
	const refused = routeRefused(runId, {
		type: request.targetType,
		id: request.targetId,
	});
	if (refused) {
		upsertWork(runId, `private:${request.targetType}:${request.targetId}`, {
			kind: "assessment",
			ip: target.ip,
			port: null,
			driver: null,
			label: `${target.ip}: ${refused}`,
			confidence: 1,
			detail: { keptPrivate: true, reason: refused },
		});
		throw new ToolRefusal(refused);
	}
	const zone = zoneName();
	const fqdn = zone
		? `${request.label}.${zone}`
		: `${request.label} under your private zone`;
	const key = `route:${request.targetType}:${request.targetId}`;
	const proxy = request.system === "proxy";
	const providers = listPublicProviders();
	const hasDns = providers.some((p) => p.driver === "technitium");
	const hasProxy = providers.some((p) => p.driver === "npm");
	const summary = proxy
		? `Private name ${request.label} with a proxy host for ${request.targetType} ${request.targetId}`
		: `Private DNS name ${request.label} for ${request.targetType} ${request.targetId}`;
	if (!hasDns || (proxy && !hasProxy))
		return done(
			upsertPlan(runId, `${key}:manual:${request.system}`, {
				system: request.system,
				summary,
				action: null,
				input: { ...request },
				status: "manual",
				after: !hasDns
					? {
							name: fqdn,
							type: "A",
							value: proxy ? "the address of your proxy" : target.ip,
						}
					: { name: fqdn, forwardTo: targetUrl(target) },
				reason: !hasDns
					? `Ancharr changes DNS only in Technitium. In your DNS server, add an A record ${fqdn} pointing to ${proxy ? "your proxy" : target.ip}.`
					: `Ancharr adds proxy hosts only in NGINX Proxy Manager. In your proxy, forward ${fqdn} to ${targetUrl(target)}.`,
			}),
		);
	const input = {
		targetType: request.targetType,
		targetId: request.targetId,
		label: request.label,
		...(proxy && { proxy: {} }),
	};
	const existing = listPlans(runId).find(
		(item) =>
			item.status === "proposed" &&
			item.action === ROUTE_ACTION &&
			planKeyOf(item) === key,
	);
	// Asking for a proxy on a name already planned turns that item into a name with a proxy.
	if (existing) {
		const current = existing.input as Record<string, unknown>;
		if (proxy && current.proxy === undefined)
			updatePlanRequest(existing.id, {
				system: "proxy",
				summary,
				input: { ...current, label: request.label, proxy: {} },
			});
		return done(listPlans(runId).find((i) => i.id === existing.id) ?? existing);
	}
	return done(
		upsertPlan(runId, key, {
			system: request.system,
			summary,
			action: ROUTE_ACTION,
			input,
		}),
	);
}

function targetUrl(target: { ip: string }): string {
	const t = target as { url?: string; adminUrl?: string };
	return t.url ?? t.adminUrl ?? `http://${target.ip}`;
}

function planKeyOf(item: ExternalPlanItem): string {
	const input = item.input as { targetType?: string; targetId?: string };
	return `route:${input.targetType}:${input.targetId}`;
}

const PREVIEW_TTL_MS = 60_000;
const lastRefresh = new Map<string, number>();

/** The existing actions' own entry points; replaceable only so tests never reach another system. */
export interface PlanActions {
	preview: typeof previewPrivateRoute;
	propose: typeof proposePrivateRoute;
	/** One item's approval, for the owner whose single proof approvePlan took. */
	approve: (
		acting: ActingOwner,
		id: string,
		planHash: string,
		deps?: PrivateRouteDeps & TailscaleTagDeps,
	) => Promise<unknown>;
	choices: (label: string) => Promise<RouteChoices>;
	tagPreview: typeof previewTailscaleTag;
	tagPropose: typeof proposeTailscaleTag;
}

const realActions: PlanActions = {
	preview: previewPrivateRoute,
	propose: proposePrivateRoute,
	approve: approveAs,
	choices: (label) => privateRouteChoices(label),
	tagPreview: previewTailscaleTag,
	tagPropose: proposeTailscaleTag,
};

const withActions = (actions?: Partial<PlanActions>): PlanActions => ({
	...realActions,
	...actions,
});

/**
 * Picks the server may make. An owner's pick is kept only while it is still in the fresh list;
 * otherwise it is dropped and the item waits for a new pick.
 */
function routeOptions(
	item: ExternalPlanItem,
	found: RouteChoices,
): PlanOptions {
	const previous = item.options?.chosen ?? {};
	const owner = new Set(ownerPicked(item));
	const wantsProxy = (item.input as { proxy?: unknown }).proxy !== undefined;
	const now = Date.now();
	const keep = <T>(key: keyof PlanChosen, offered: T[]): T | undefined => {
		const value = previous[key] as T | undefined;
		if (value !== undefined && offered.includes(value)) return value;
		owner.delete(key);
		return undefined;
	};
	const options: PlanOptions = {
		dnsProviders: choices(found.dns).map((c, i) => ({
			...c,
			authoritative: found.dns[i].authoritative,
		})),
		chosen: {},
	};
	const authoritative = found.dns.filter((d) => d.authoritative);
	const chosen: PlanChosen = {
		dnsProviderId: owner.has("dnsProviderId")
			? keep(
					"dnsProviderId",
					found.dns.map((d) => d.id),
				)
			: authoritative.length === 1
				? authoritative[0].id
				: undefined,
	};
	if (wantsProxy) {
		options.proxyProviders = choices(found.proxies);
		chosen.proxyProviderId = owner.has("proxyProviderId")
			? keep(
					"proxyProviderId",
					found.proxies.map((x) => x.id),
				)
			: found.proxies.length === 1
				? found.proxies[0].id
				: undefined;
		const npm = found.proxies.find((x) => x.id === chosen.proxyProviderId);
		if (npm) {
			const certificates = npm.choices.certificates.filter(
				(c) =>
					Date.parse(c.expiresOn) > now &&
					c.domains.some((d) => coversName(d, found.fqdn)),
			);
			options.certificates = choices(certificates);
			options.accessLists = choices(npm.choices.accessLists);
			// Only when every existing private route in this zone uses the same certificate and
			// access list; otherwise an admin page could inherit a permissive list unnoticed.
			const inZone = npm.choices.hosts.filter((h) =>
				h.domains.some((d) => d === found.zone || d.endsWith(`.${found.zone}`)),
			);
			const one = <T>(values: T[]): T | undefined =>
				values.length && values.every((v) => v === values[0])
					? values[0]
					: undefined;
			const cert = one(inZone.map((h) => h.certificateId));
			const acl = one(inZone.map((h) => h.accessListId));
			chosen.certificateId = owner.has("certificateId")
				? keep(
						"certificateId",
						certificates.map((c) => c.id),
					)
				: cert && certificates.some((c) => c.id === cert)
					? cert
					: undefined;
			chosen.accessListId = owner.has("accessListId")
				? keep(
						"accessListId",
						npm.choices.accessLists.map((a) => a.id),
					)
				: acl && npm.choices.accessLists.some((a) => a.id === acl)
					? acl
					: undefined;
		} else {
			owner.delete("certificateId");
			owner.delete("accessListId");
		}
	}
	options.chosen = chosen;
	return { ...options, ...(owner.size && { ownerPicked: [...owner] }) };
}

function ownerPicked(item: ExternalPlanItem): string[] {
	return [...(item.options?.ownerPicked ?? [])];
}

function routeInput(item: ExternalPlanItem, chosen: PlanChosen): unknown {
	const input = item.input as Record<string, unknown>;
	return {
		targetType: input.targetType,
		targetId: input.targetId,
		label: input.label,
		...(chosen.dnsProviderId && { dnsProviderId: chosen.dnsProviderId }),
		...(input.proxy !== undefined && {
			proxy: {
				...(chosen.proxyProviderId && { providerId: chosen.proxyProviderId }),
				...(chosen.accessListId && { accessListId: chosen.accessListId }),
				...(chosen.certificateId && { certificateId: chosen.certificateId }),
			},
		}),
	};
}

function tagOptions(item: ExternalPlanItem): PlanOptions {
	const hostId = (item.input as { hostId: string }).hostId;
	const host = readKnowledgeSnapshotFromDb().hosts.find((h) => h.id === hostId);
	const owner = new Set(ownerPicked(item));
	const previous = item.options?.chosen ?? {};
	const connections = listPublicProviders().filter(
		(p) => p.driver === "tailscale",
	);
	const ownedProvider =
		owner.has("tailscaleProviderId") &&
		connections.some((c) => c.id === previous.tailscaleProviderId);
	if (!ownedProvider) owner.delete("tailscaleProviderId");
	const tailscaleProviderId = ownedProvider
		? previous.tailscaleProviderId
		: connections.length === 1
			? connections[0].id
			: undefined;
	const devices = (
		connections.find((c) => c.id === tailscaleProviderId)?.reading?.items ?? []
	).filter((i) => i.kind === "device" && i.id.startsWith("node:"));
	const addresses = new Set(
		[host?.ip, ...(host?.aliasIps ?? [])].filter(Boolean),
	);
	// Preselected by address only: any tailnet member can choose its own name.
	const matches = devices.filter((d) =>
		addresses.has(d.detail?.split(" · ")[0] ?? ""),
	);
	const nodeIds = devices.map((d) => d.id.slice("node:".length));
	const ownedNode =
		owner.has("nodeId") && nodeIds.includes(previous.nodeId ?? "");
	if (!ownedNode) owner.delete("nodeId");
	const nodeId = ownedNode
		? previous.nodeId
		: matches.length === 1
			? matches[0].id.slice("node:".length)
			: undefined;
	return {
		tailscaleProviders: choices(
			connections.map((c) => ({ id: c.id, name: c.name })),
		),
		devices: choices(
			devices.map((d) => ({ id: d.id.slice("node:".length), name: d.name })),
		),
		chosen: { tailscaleProviderId, nodeId },
		...(owner.size && { ownerPicked: [...owner] }),
		...(item.options?.confirmDevice && {
			confirmDevice: item.options.confirmDevice,
		}),
	};
}

const tagInput = (item: ExternalPlanItem, chosen: PlanChosen) => ({
	hostId: (item.input as { hostId: string }).hostId,
	...(chosen.tailscaleProviderId && { providerId: chosen.tailscaleProviderId }),
	...(chosen.nodeId && { nodeId: chosen.nodeId }),
});

const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/** Read options again, keep owner picks, and store a new input only when a pick changed. */
async function refreshOptions(
	item: ExternalPlanItem,
	actions: PlanActions,
): Promise<ExternalPlanItem> {
	let options: PlanOptions;
	let input: unknown;
	if (item.action === ROUTE_ACTION) {
		try {
			options = routeOptions(
				item,
				await actions.choices(String((item.input as { label: string }).label)),
			);
		} catch {
			return item;
		}
		input = routeInput(item, options.chosen);
	} else {
		options = tagOptions(item);
		input = tagInput(item, options.chosen);
	}
	if (!same(input, item.input)) setPlanChoice(item.id, input, options);
	else setPlanOptions(item.id, options);
	return listPlans(item.runId).find((i) => i.id === item.id) ?? item;
}

/**
 * The exact device name from the latest preview, for the approval that reads the previews again
 * first: the owner types the name the card shows, and the action gets the device's own. Dropped
 * when a new preview starts, so a failed one leaves none, and an approval without it is refused.
 */
const rawNames = new Map<string, { shown: string; name: string }>();

const ACCESS_LIST_NOTE =
	"What the access list allows is set in NGINX Proxy Manager and can be changed there later.";

async function preview(
	item: ExternalPlanItem,
	actions: PlanActions,
	deps?: PrivateRouteDeps & TailscaleTagDeps,
): Promise<void> {
	rawNames.delete(item.id);
	try {
		if (item.action === TAG_ACTION) {
			const { preview: p } = await actions.tagPreview(item.input, deps);
			// The owner types the name the card shows; one that cannot be shown safely is replaced
			// by the device's id.
			const shown = label(p.confirmName).text;
			const typed = shown === p.confirmName ? shown : p.node.nodeId;
			rawNames.set(item.id, { shown: typed, name: p.confirmName });
			setPlanOptions(item.id, { ...item.options, confirmDevice: typed });
			// The connection is read again at every preview, so a renamed one changes the plan's hash.
			const providerId = (item.input as { providerId?: string }).providerId;
			const tailnet = listPublicProviders().find(
				(c) => c.driver === "tailscale" && c.id === providerId,
			);
			setPlanPreview(item.id, {
				before: {
					tailnet: tailnet
						? { id: tailnet.id, name: label(tailnet.name).text }
						: null,
					user: p.node.user,
					tags: p.node.tags,
					device: label(p.node.name).text,
					hostname: label(p.node.hostname ?? "").text,
					os: label(p.node.os ?? "").text,
					addresses: p.node.addresses,
				},
				after: {
					tag: p.tag,
					effects: p.effects,
					canApply: p.canApply,
					...(p.reason && { reason: p.reason }),
				},
				revision: p.revision,
			});
			return;
		}
		const { preview: p } = await actions.preview(item.input, deps);
		const dnsId = (item.input as { dnsProviderId?: string }).dnsProviderId;
		const dnsServer = item.options?.dnsProviders?.find((d) => d.id === dnsId);
		const proxied = (item.input as { proxy?: unknown }).proxy !== undefined;
		setPlanPreview(item.id, {
			before: {
				zone: p.zone,
				dns: p.dns,
				proxy: p.proxy,
				...(dnsServer && {
					dnsServer: {
						name: dnsServer.label.text,
						authoritative: dnsServer.authoritative === true,
					},
				}),
			},
			after: {
				fqdn: p.fqdn,
				recordIp: p.recordIp,
				upstream: p.upstream,
				...(proxied && { accessListNote: ACCESS_LIST_NOTE }),
				canApply: p.canApply,
				...(p.reason && { reason: p.reason }),
			},
			revision: p.revision,
		});
	} catch (error) {
		setPlanPreview(item.id, {
			before: null,
			after: {
				canApply: false,
				reason: error instanceof ActionFailure ? error.message : fixed.failed,
			},
			revision: null,
		});
	}
}

/**
 * Read choices and preview every proposed item through its action. Runs only inside the
 * signed-in owner's request, at most once a minute unless forced.
 */
export async function refreshPlanPreviews(
	runId: string,
	options: {
		force?: boolean;
		/** Only these items: a choice never re-reads the items it did not touch. */
		only?: Set<string>;
		deps?: PrivateRouteDeps & TailscaleTagDeps;
		actions?: Partial<PlanActions>;
	} = {},
): Promise<void> {
	const pending = listPlans(runId).filter(
		(item) =>
			item.status === "proposed" &&
			item.action &&
			(!options.only || options.only.has(item.id)),
	);
	// New items are read at once; the rest at most once a minute, so polling never hammers
	// another system.
	const fresh = !pending.some((item) => !item.options);
	const at = lastRefresh.get(runId) ?? 0;
	if (!options.force && fresh && Date.now() - at < PREVIEW_TTL_MS) return;
	if (!options.only) lastRefresh.set(runId, Date.now());
	const actions = withActions(options.actions);
	for (const item of pending) {
		const fresh = await refreshOptions(item, actions);
		if (fresh.ready) await preview(fresh, actions, options.deps);
	}
}

export interface PlanPicks {
	dnsProviderId?: string;
	proxyProviderId?: string;
	accessListId?: number;
	certificateId?: number;
	tailscaleProviderId?: string;
	nodeId?: string;
}

const pickLists: Record<keyof PlanPicks, keyof PlanOptions | null> = {
	dnsProviderId: "dnsProviders",
	proxyProviderId: "proxyProviders",
	accessListId: "accessLists",
	certificateId: "certificates",
	tailscaleProviderId: "tailscaleProviders",
	nodeId: "devices",
};

/**
 * The owner picks on the plan card. Only ids the card offered are accepted; applyToAll gives the
 * same pick to every other proposed item that offers it. Picked items are previewed again.
 */
export async function choosePlan(
	runId: string,
	itemId: string,
	picks: PlanPicks,
	applyToAll: boolean,
	options: {
		deps?: PrivateRouteDeps & TailscaleTagDeps;
		actions?: Partial<PlanActions>;
	} = {},
): Promise<boolean> {
	const items = listPlans(runId).filter(
		(i) => i.status === "proposed" && i.action,
	);
	const item = items.find((i) => i.id === itemId);
	if (!item?.options) return false;
	const offered = (
		target: ExternalPlanItem,
		key: keyof PlanPicks,
		value: unknown,
	) => {
		const list = target.options?.[pickLists[key] as keyof PlanOptions] as
			| PlanChoice<string | number>[]
			| undefined;
		return Boolean(list?.some((c) => c.id === value));
	};
	const entries = Object.entries(picks).filter(([, v]) => v !== undefined) as [
		keyof PlanPicks,
		string | number,
	][];
	// One pick per call, checked against the lists of this item's own proxy or tailnet.
	if (entries.length !== 1 || !offered(item, entries[0][0], entries[0][1]))
		return false;
	const [key] = entries[0];
	// Ids of access lists and certificates mean something only on their own proxy, and a device
	// is never given to another item.
	const sameSource = (target: ExternalPlanItem) =>
		key === "accessListId" || key === "certificateId"
			? target.options?.chosen.proxyProviderId ===
				item.options?.chosen.proxyProviderId
			: key !== "nodeId";
	const targets = applyToAll
		? items.filter((t) => t.id === item.id || sameSource(t))
		: [item];
	const touched = new Set<string>();
	for (const target of targets) {
		if (!target.options) continue;
		const usable = entries.filter(([k, v]) => offered(target, k, v));
		if (!usable.length) continue;
		touched.add(target.id);
		const chosen = {
			...target.options.chosen,
			...Object.fromEntries(usable),
		} as PlanChosen;
		// A device id means something only within its own tailnet: a new tailnet clears it.
		if (usable.some(([k]) => k === "tailscaleProviderId")) {
			chosen.nodeId = undefined;
			delete (target.options as { confirmDevice?: string }).confirmDevice;
		}
		// A new proxy means its lists must be read again.
		if (usable.some(([k]) => k === "proxyProviderId")) {
			if (!usable.some(([k]) => k === "certificateId"))
				chosen.certificateId = undefined;
			if (!usable.some(([k]) => k === "accessListId"))
				chosen.accessListId = undefined;
		}
		const nextOptions = {
			...target.options,
			chosen,
			ownerPicked: [
				...new Set([...ownerPicked(target), ...usable.map(([k]) => k)]),
			].filter(
				// A device picked on another tailnet is no longer the owner's pick.
				(k) =>
					k !== "nodeId" || !usable.some(([u]) => u === "tailscaleProviderId"),
			),
		};
		setPlanChoice(
			target.id,
			target.action === TAG_ACTION
				? tagInput(target, chosen)
				: routeInput(target, chosen),
			nextOptions,
		);
	}
	await refreshPlanPreviews(runId, { force: true, only: touched, ...options });
	return true;
}

export type PlanOutcome =
	| {
			ok: true;
			applied: number;
			failed: number;
			unverified: number;
			open: number;
	  }
	| { ok: false; reason: "changed" | "empty" };

/**
 * The items an approval covers: proposed, every id chosen, and the action's preview can apply.
 * A Tailscale tag counts only when the owner typed its device name, as the card shows it.
 */
export function includedItems(
	runId: string,
	confirmNames: Readonly<Record<string, string>> = {},
): ExternalPlanItem[] {
	return listPlans(runId).filter(
		(item) =>
			item.status === "proposed" &&
			item.ready &&
			(item.after as { canApply?: boolean } | null)?.canApply === true &&
			(item.action !== TAG_ACTION || Boolean(confirmNames[item.id])),
	);
}

/**
 * The owner's approval, bound to the hash of what they saw and to the items their card counted.
 * Every item is previewed again; if anything differs, nothing runs and the new plan is shown.
 * Each item is claimed (proposed to applying) before it runs, so a second submit cannot run or
 * overwrite it, and runs through the action's own propose and approve. An item that cannot
 * apply, or a tag without the device name typed exactly as shown, stays open.
 */
export async function approvePlan(
	runId: string,
	shownHash: string,
	options: {
		/** Ids the owner's card counted as included; must equal the server's own set. */
		items?: readonly string[];
		confirmNames?: Record<string, string>;
		/** The owner's approval from the handler that received it; never kept. */
		proof?: OwnerProof;
		deps?: PrivateRouteDeps & TailscaleTagDeps;
		actions?: Partial<PlanActions>;
	} = {},
): Promise<PlanOutcome> {
	const { deps } = options;
	// The proof is used up here, once for the whole approval; every item runs as that owner.
	const acting = takeProof(options.proof, "approve");
	const actions = withActions(options.actions);
	await refreshPlanPreviews(runId, { force: true, deps, actions });
	const current = planHash(runId);
	if (!current) return { ok: false, reason: "empty" };
	if (current !== shownHash) return { ok: false, reason: "changed" };
	const items = includedItems(runId, options.confirmNames);
	const ids = new Set(items.map((i) => i.id));
	// Tags left out because no device name was typed stay open for a later approval.
	let open = includedItems(runId, untyped(runId)).length - items.length;
	if (
		options.items &&
		(options.items.length !== ids.size ||
			!options.items.every((id) => ids.has(id)))
	)
		return { ok: false, reason: "changed" };
	let applied = 0;
	let failed = 0;
	let unverified = 0;
	for (const item of items) {
		// Whoever approved must still be allowed to, for each change; the rest stays proposed.
		if (!isAdministrator(acting.userId))
			throw new ActionFailure(403, "Admin role required");
		const input = item.input as {
			targetType?: "host" | "service";
			targetId?: string;
		};
		// Checked again now: a route setup may not propose is never applied.
		const refused =
			item.action === ROUTE_ACTION && input.targetType && input.targetId
				? routeRefused(runId, { type: input.targetType, id: input.targetId })
				: null;
		if (refused) {
			setPlanStatus(item.id, "rejected", refused, "proposed");
			continue;
		}
		let confirmName: string | undefined;
		if (item.action === TAG_ACTION) {
			const typed = options.confirmNames?.[item.id];
			const names = rawNames.get(item.id);
			if (!names || typed !== names.shown) {
				setPlanReason(item.id, fixed.name);
				open++;
				continue;
			}
			confirmName = names.name;
		}
		if (!claimPlanItem(item.id)) continue;
		const settle = (
			status: "applied" | "failed" | "unverified",
			reason: string | null = null,
		) => {
			setPlanStatus(item.id, status, reason, "applying");
			if (status === "applied") applied++;
			else if (status === "failed") failed++;
			else unverified++;
		};
		try {
			const { job } =
				item.action === TAG_ACTION
					? await actions.tagPropose(
							{
								...(item.input as object),
								revision: item.revision,
								acknowledgeOwnership: true,
								confirmName,
							},
							"ui",
							deps,
						)
					: await actions.propose(
							{ ...(item.input as object), revision: item.revision },
							"ui",
							deps,
						);
			// Stored first, so a crash from here is settled from this exact job at start.
			setPlanJob(item.id, job.id);
			const receipt = (await actions.approve(
				acting,
				job.id,
				job.planHash,
				deps,
			)) as { status?: string; guidance?: unknown; result?: unknown };
			if (receipt.status === "succeeded") settle("applied");
			else if (receipt.status === "unverified")
				settle("unverified", guidanceOf(receipt));
			else settle("failed", fixed.failed);
		} catch (error) {
			settle(
				"failed",
				error instanceof ActionFailure && error.status === 409
					? fixed.stale
					: fixed.failed,
			);
		}
	}
	appendEvent(
		runId,
		"change",
		readRun(runId)?.phase ?? "report",
		`You approved the plan: ${applied} applied, ${failed} failed${unverified ? `, ${unverified} with an outcome Ancharr could not confirm` : ""}${open ? `, ${open} waiting for the typed device name` : ""}. Changes to other systems are not undone by a run.`,
		{ applied, failed, unverified, open },
	);
	return { ok: true, applied, failed, unverified, open };
}

/** The action's own guidance for an outcome it could not confirm, or fixed text. */
function guidanceOf(receipt: { guidance?: unknown; result?: unknown }): string {
	const text =
		typeof receipt.guidance === "string"
			? receipt.guidance
			: typeof (receipt.result as { guidance?: unknown } | null)?.guidance ===
					"string"
				? (receipt.result as { guidance: string }).guidance
				: "";
	// Up to 600 characters: the end of the guidance holds the values to check.
	const safe = text ? label(text, 600).text : "";
	return safe && safe !== "(name hidden)" ? safe : fixed.unverified;
}

/** Every tag counted as typed: what the card could include once names are typed. */
function untyped(runId: string): Record<string, string> {
	return Object.fromEntries(
		listPlans(runId)
			.filter((i) => i.action === TAG_ACTION)
			.map((i) => [i.id, "typed"]),
	);
}

/**
 * The owner's decline, bound like an approval to the hash of the plan they saw: if the plan has
 * changed since, nothing is declined. Checked and written in one transaction.
 */
export function rejectPlan(runId: string, shownHash: string): boolean {
	return sqlite
		.transaction(() => {
			if (planHash(runId) !== shownHash) return false;
			for (const item of listPlans(runId))
				if (item.status === "proposed") setPlanStatus(item.id, "rejected");
			return true;
		})
		.immediate();
}
