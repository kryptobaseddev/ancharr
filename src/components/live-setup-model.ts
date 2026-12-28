import { type Driver, driverLabels, drivers } from "#/lib/adapters/providers";
import {
	ACCEPT_CONFIDENCE,
	waitsForOwnerDecision,
} from "#/lib/ai/setup-agent/types";
import { inItsWords } from "#/lib/discovery/self-description";
import {
	type PlanChoice,
	type PlanOption,
	planChoices,
	type SetupChange,
	type SetupCommand,
	type SetupDevice,
	type SetupEvent,
	type SetupPhase,
	type SetupPlanItem,
	type SetupQuestion,
	type SetupRelation,
	type SetupRun,
	type SetupRunView,
	type SetupWork,
} from "./setup-agent-client";

export const phaseLabels: Record<SetupPhase, string> = {
	orient: "Getting ready",
	sweep: "Scanning your network",
	identify: "Identifying services",
	connect: "Connecting services",
	crawl: "Following leads",
	correlate: "Drawing the map",
	propose: "Checking for problems",
	document: "Writing notes",
	schedule: "Scheduling checks",
	report: "Preparing the report",
};

export const plural = (count: number, one: string, many = `${one}s`) =>
	`${count} ${count === 1 ? one : many}`;

const text = (value: unknown): string | null =>
	typeof value === "string" && value.trim() ? value : null;

/** A device as this run knows it: with one of the services on it, or by itself. */
type Known = Pick<SetupWork, "detail">;

/** What the home's own servers, or else the device, call it. Network text. */
export const knownAs = (work: Known): string | null =>
	text(work.detail.knownAs);

/** What the device says it is, in a sentence. The product in it is text from the device. */
export const saysItIs = (work: Known): string | null => {
	const { kind, product } = record(work.detail.says) as NonNullable<
		SetupDevice["says"]
	>;
	return inItsWords({ kind: kind ?? null, product: product ?? null });
};

/** A name as recorded, without the address setup adds when it knows no better. */
const bareName = (name: string) =>
	name.replace(/ at \d{1,3}(?:\.\d{1,3}){3}$/, "");

/** Setup's own words for a device it has no name for. */
const placeholders = ["Unidentified device", "Device", "NAS"];

export interface DeviceName {
	name: string;
	/**
	 * Who says so: the owner, the home's own servers now, an earlier record, or only the device:
	 * with the name it gives itself, or else with its product.
	 */
	from: "owner" | "network" | "record" | "itself" | "device";
}

/** What to call the device something was found on, or null while only its address is known. */
export function deviceName(work: Known): DeviceName | null {
	const device = record(work.detail.device);
	const name = text(device.name);
	const placeholder = name && placeholders.includes(bareName(name));
	// Saying what a device is confirms its record, also while setup's own words are still its name.
	// Those end in the address; "NAS" alone is a name somebody typed.
	if (
		name &&
		device.confirmed === true &&
		!(placeholder && name !== bareName(name))
	)
		return { name, from: "owner" };
	const known = knownAs(work);
	if (known)
		return {
			name: known,
			from: work.detail.ownName === true ? "itself" : "network",
		};
	if (name && !placeholder) return { name, from: "record" };
	const product = text(record(work.detail.says).product);
	return product ? { name: product, from: "device" } : null;
}

/** The words for a name that only the device gives. */
export const ITS_OWN_NAME = "Name the device gives itself, not confirmed";

export interface MapHost {
	ip: string;
	called: DeviceName | null;
	/** What it says it is. */
	says: string | null;
	services: SetupWork[];
}

export interface MapNetwork {
	/** The first three parts of the address, such as 192.168.1. */
	prefix: string;
	hosts: MapHost[];
}

const order = (ip: string) =>
	ip.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);

/** Group what was found by network and device, in address order so the map stays put as it grows. */
export function networkMap(
	work: readonly SetupWork[],
	/** Shown when they have a name or say what they are, also without a service on them. */
	devices: readonly SetupDevice[] = [],
): MapNetwork[] {
	const hosts = new Map<string, SetupWork[]>();
	const byIp = new Map(devices.map((device) => [device.ip, { ...device }]));
	for (const item of work) {
		if (item.kind !== "candidate" || !item.ip || item.status === "skipped")
			continue;
		hosts.set(item.ip, [...(hosts.get(item.ip) ?? []), item]);
	}
	for (const [ip, detail] of byIp)
		if (!hosts.has(ip) && (deviceName({ detail }) || saysItIs({ detail })))
			hosts.set(ip, []);
	const networks = new Map<string, MapHost[]>();
	for (const ip of [...hosts.keys()].sort((a, b) => order(a) - order(b))) {
		const prefix = ip.split(".").slice(0, 3).join(".");
		const services = (hosts.get(ip) ?? []).sort(
			// A proxy comes before the names it serves on the same port.
			(a, b) =>
				(a.port ?? 0) - (b.port ?? 0) ||
				Number(Boolean(a.detail.hostHeader)) -
					Number(Boolean(b.detail.hostHeader)),
		);
		const device = services[0] ?? { detail: byIp.get(ip) ?? {} };
		networks.set(prefix, [
			...(networks.get(prefix) ?? []),
			{ ip, called: deviceName(device), says: saysItIs(device), services },
		]);
	}
	return [...networks].map(([prefix, items]) => ({ prefix, hosts: items }));
}

/** Setup is at work, waits for the owner, or has filled the inventory. */
export const ownsInventory = (view: SetupRunView | null | undefined) =>
	Boolean(
		view &&
			(!isOver(view.run) ||
				whatWaits(view) ||
				view.changes.some(
					(change) => change.kind === "host" && change.status === "applied",
				)),
	);

/** Services the hub recognizes without a driver. Fixed names, never a label from the network. */
const knownServices: Record<string, string> = {
	emby: "Emby",
	portainer: "Portainer",
	proxmox: "Proxmox VE",
	truenas: "TrueNAS",
	unraid: "Unraid",
	grafana: "Grafana",
	immich: "Immich",
	transmission: "Transmission",
	jellyseerr: "Jellyseerr",
};

const productName = (service: unknown): string | null => {
	const driver = drivers.find((item) => item === service);
	if (driver) return driverLabels[driver];
	return typeof service === "string" && Object.hasOwn(knownServices, service)
		? knownServices[service]
		: null;
};

/** What a weak match suggests, until something proves it or the owner says so. */
export const possibleServices = (
	work: SetupWork,
): { id: string; name: string }[] =>
	Array.isArray(work.detail.possible) &&
	work.detail.connected !== true &&
	work.detail.ownerConfirmed !== true &&
	!text(work.detail.ownerName)
		? work.detail.possible.flatMap((id) => {
				const name = productName(id);
				return name ? [{ id: String(id), name }] : [];
			})
		: [];

/** A guess the hub would not act on, unless the owner or a connection settled it. */
const isGuess = (work: SetupWork) =>
	work.confidence < ACCEPT_CONFIDENCE &&
	work.detail.ownerConfirmed !== true &&
	work.detail.connected !== true;

const guessedName = (work: SetupWork) =>
	work.driver ? driverLabels[work.driver] : productName(work.detail.service);

const fixedName = (work: SetupWork): string | null =>
	// Recorded only as a device: nobody knows the service, or the owner said it is not that one.
	work.detail.asDevice === true ||
	isGuess(work) ||
	possibleServices(work).length
		? null
		: guessedName(work);

/** What the hub concluded. Only a recognized service gets a name; the rest stays a quote. */
export function serviceName(work: SetupWork): {
	name: string;
	reported: string | null;
} {
	const named = text(work.detail.ownerName);
	if (named) return { name: named, reported: null };
	const fixed = fixedName(work);
	if (fixed) return { name: fixed, reported: null };
	const suggested = possibleServices(work).map(({ name }) => name);
	const guess = work.detail.asDevice === true ? null : guessedName(work);
	const possible = suggested.length ? suggested : guess ? [guess] : [];
	const label = text(work.label);
	return {
		name: possible.length
			? `Possibly ${possible.join(" or ")}`
			: "Unidentified service",
		// The scan's own words for no answer: nothing was reported.
		reported: label === "Unknown service" ? null : label,
	};
}

const proxies = ["caddy", "npm", "traefik"];

/**
 * Where a service answers. One found by a name answers there; the address is only its proxy's,
 * which is named when exactly one was recognized on that device. The name is network text.
 */
export function foundAt(
	work: SetupWork,
	all: readonly SetupWork[],
): { place: string; through: string | null } {
	const name = text(work.detail.hostHeader);
	if (!name) return { place: `${work.ip}:${work.port}`, through: null };
	const known = new Set(
		all.flatMap(({ kind, ip, detail }) =>
			kind === "candidate" &&
			ip === work.ip &&
			!detail.hostHeader &&
			proxies.includes(String(detail.service))
				? (productName(detail.service) ?? [])
				: [],
		),
	);
	const [proxy] = known;
	return {
		place: name,
		through:
			known.size === 1
				? `through ${proxy} (${work.ip})`
				: `through a proxy at ${work.ip}`,
	};
}

/** What the hub said when its last look at this name proved nothing, or was not taken. */
export function lookNote(view: SetupRunView, work: SetupWork): string | null {
	const name = text(work.detail.hostHeader);
	if (!name) return null;
	let note: string | null = null;
	for (const event of view.events) {
		// The owner said yes again: the next look has the word.
		if (event.data.work === work.id) note = null;
		else if (
			/^Ancharr (?:could not confirm|did not look at) /.test(event.text) &&
			[". ", ", "].some((end) => event.text.includes(` at ${name}${end}`))
		)
			note = event.text;
	}
	return note;
}

/** The owner named the device, and nothing hints at what answers there: nothing left to ask. */
const isSettledDevice = (work: SetupWork) =>
	!work.detail.hostHeader &&
	deviceName(work)?.from === "owner" &&
	!possibleServices(work).length;

/** Known by the owner's name for its device alone. */
const isNamedOnly = (work: SetupWork) =>
	!fixedName(work) && isSettledDevice(work);

/** Recorded without knowing what it is, and not named by the owner yet. */
export const isUnidentified = (work: SetupWork) =>
	work.kind === "candidate" &&
	work.status !== "skipped" &&
	!fixedName(work) &&
	!text(work.detail.ownerName) &&
	!isNamedOnly(work);

/** Everything not identified, one entry per device. A name behind a proxy is its own entry. */
export function toName(view: SetupRunView): SetupWork[][] {
	const groups = new Map<string, SetupWork[]>();
	for (const work of view.work.filter(isUnidentified)) {
		// A name behind a proxy has no record of its own: only what it is can be said.
		if (!canName(work) && !possibleServices(work).length) continue;
		const own = work.detail.hostHeader || work.detail.serviceId;
		const key = own ? work.id : `${work.ip}`;
		groups.set(key, [...(groups.get(key) ?? []), work]);
	}
	// Those that only need a yes come first.
	return [...groups.values()].sort(
		([a], [b]) => Number(!suggestedName(a)) - Number(!suggestedName(b)),
	);
}

/** The name to offer. Behind a proxy the address, and its name, are the proxy's. */
export const suggestedName = (work: SetupWork): DeviceName | null =>
	work.detail.hostHeader || work.detail.serviceId ? null : deviceName(work);

/** Whether the owner can still name it: their own name for a device is never asked again. */
export const canName = (work: SetupWork): boolean =>
	(!work.detail.hostHeader || Boolean(work.detail.serviceId)) &&
	suggestedName(work)?.from !== "owner";

const NAMES_AT_ONCE = 300;

type GivenName = Extract<SetupCommand, { op: "names" }>["names"][number];

/** A name to save, with what the record is called on this screen. */
export function givenName(
	view: SetupRunView,
	work: SetupWork,
	name: string,
): GivenName {
	const service = text(work.detail.serviceId);
	const shown = service
		? view.records?.find(({ ref }) => ref === `service:${service}`)?.name
		: record(work.detail.device).name;
	return {
		workId: work.id,
		name,
		...(typeof shown === "string" && { shown }),
	};
}

/**
 * Words that do not look like a name. Hub AI reads a confirmed name as the owner's word, so a
 * sentence is never confirmed along with others, and neither is a very long name, whoever gave
 * it. The home's own servers may use more words than a device. A host name joins its words
 * with dashes, such as living-room-apple-tv-2, so it may have one more. An earlier record does not
 * tell who gave the name, so it counts as the device.
 */
export function needsOwnSave(work: SetupWork, name: string): boolean {
	const suggested = suggestedName(work);
	return (
		suggested !== null &&
		suggested.from !== "owner" &&
		name.trim() === suggested.name.trim() &&
		([...name.trim()].length > 40 ||
			(suggested.from !== "network" &&
				(name.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).length >
					(/\s/.test(name.trim()) ? 4 : 5)))
	);
}

/** What one press confirms: what the owner typed, else the name already known. */
export const namesToConfirm = (
	view: SetupRunView,
	typed: Readonly<Record<string, string>>,
): GivenName[] =>
	toName(view)
		.flatMap(([work]) => {
			const name = (typed[work.id] ?? suggestedName(work)?.name ?? "").trim();
			return name && canName(work) && !needsOwnSave(work, name)
				? [givenName(view, work, name)]
				: [];
		})
		.slice(0, NAMES_AT_ONCE);

/** The names the owner gave last in this run, which one press takes back. */
export function lastNames(
	view: SetupRunView,
): { batch: string; count: number } | null {
	const given = view.work.flatMap(({ detail }) =>
		Array.isArray(detail.names) ? detail.names.map(record) : [],
	);
	// A batch says when it was made. One that could not be undone lets the others go first.
	const last = given
		.filter(({ batch }) => text(batch))
		.sort(
			(a, b) =>
				Number(b.kept === true) - Number(a.kept === true) ||
				String(a.batch).localeCompare(String(b.batch)),
		)
		.at(-1);
	return last
		? {
				batch: String(last.batch),
				count: given.filter(({ batch }) => batch === last.batch).length,
			}
		: null;
}
/** Addresses other systems pointed at that setup has not followed. The host is network text. */
export function openLeads(
	work: readonly SetupWork[],
): { id: string; host: string; reason: string }[] {
	return work.flatMap((item) => {
		if (
			item.kind !== "lead" ||
			item.status === "done" ||
			item.detail.seed === true
		)
			return [];
		const { host } = item.detail;
		const reported =
			host && typeof host === "object" && "text" in host ? host.text : host;
		const name = text(reported) ?? item.ip;
		return name ? [{ id: item.id, host: name, reason: item.label }] : [];
	});
}

/** Addresses in the scan that stayed silent. Silence is not proof that nothing is there. */
export function unanswered(view: SetupRunView): number {
	return view.events.reduce(
		(sum, event) =>
			event.phase === "sweep" && typeof event.data.unanswered === "number"
				? sum + event.data.unanswered
				: sum,
		0,
	);
}

/** How sure the conclusion is and where that comes from. */
export function certainty(
	work: SetupWork,
	/** Whether an open question is about this service. */
	asked = false,
): {
	label: string;
	why: string;
	sure: boolean;
} {
	if (work.detail.connected === true)
		return {
			label: "Connected",
			why: "Ancharr read this service through a saved connection.",
			sure: true,
		};
	if (work.detail.ownerConfirmed === true || text(work.detail.ownerName))
		return { label: "Confirmed", why: "You confirmed this.", sure: true };
	if (isNamedOnly(work))
		return {
			label: "Named",
			why: "You named this device. What answers here is still not known.",
			sure: true,
		};
	if (asked)
		return {
			label: "Needs you",
			why: "Waiting for your answer.",
			sure: false,
		};
	if (fixedName(work))
		return {
			label: "Identified",
			why: `Concluded from how it answers, ${Math.round(work.confidence * 100)}% confidence.`,
			sure: true,
		};
	return {
		label: "Not known yet",
		why: serviceName(work).name.startsWith("Possibly")
			? "Its answers look like it, but do not prove it."
			: "It answers, but nothing identifies it yet.",
		sure: false,
	};
}

/** Fixed rule text naming what each observation proved. */
export function evidence(work: SetupWork): string[] {
	return Array.isArray(work.detail.rules)
		? work.detail.rules.filter((item) => typeof item === "string")
		: [];
}

export interface KeyRequest {
	driver: Driver;
	origin: string;
	tlsKeySha256: string | null;
	previousOrigin: string | null;
	previousTlsKeySha256: string | null;
	sameProductAt: string[];
}

/**
 * The service and exact address a key will be tied to, from server-owned fields only. Null when
 * either is missing or malformed: the card then takes no key at all.
 */
export function keyRequest(question: SetupQuestion): KeyRequest | null {
	const {
		driver,
		origin,
		tlsKeySha256,
		previousOrigin,
		previousTlsKeySha256,
		sameProductAt,
	} = question.credential ?? {};
	if (!driver || !drivers.includes(driver) || !origin) return null;
	try {
		const url = new URL(origin);
		if (!/^https?:$/.test(url.protocol) || url.origin !== origin) return null;
	} catch {
		return null;
	}
	return {
		driver,
		origin,
		tlsKeySha256: tlsKeySha256 ?? null,
		previousOrigin: previousOrigin ?? null,
		previousTlsKeySha256: previousTlsKeySha256 ?? null,
		sameProductAt: sameProductAt ?? [],
	};
}

const modelPrefix = /^Agent question:\s*/;

/** Separate a question the model wrote from the hub's fixed text. */
export function questionText(question: SetupQuestion): {
	text: string;
	fromModel: boolean;
} {
	return {
		text: question.prompt.replace(modelPrefix, ""),
		fromModel: modelPrefix.test(question.prompt),
	};
}

/** A run that never continues takes no answer or key: it would go nowhere. */
export const takesAnswers = (run: SetupRun) =>
	["running", "paused", "completed"].includes(run.status);

/** Questions the run can still use an answer to. */
export const openQuestions = (view: SetupRunView) =>
	takesAnswers(view.run)
		? view.questions.filter((question) => question.status === "open")
		: [];

const STALL_MS = { normal: 3 * 60_000, slow: 10 * 60_000 };
/** Progress must also look frozen from here this long, in case the hub's clock is behind. */
const STALL_WATCH_MS = 60_000;

/** When a running run last got somewhere, if that is too long ago for its pace. */
export function stalledSince(
	run: SetupRun,
	now: number,
	watchedMs: number,
): string | null {
	const at = run.progressAt ? Date.parse(run.progressAt) : Number.NaN;
	return run.status === "running" &&
		watchedMs >= STALL_WATCH_MS &&
		now - at >= STALL_MS[run.pace === "slow" ? "slow" : "normal"]
		? (run.progressAt ?? null)
		: null;
}

/** Whether the plan on screen is the one the owner has read, so a click can only approve that. */
export function planGate(
	read: string | null,
	current: string | null,
): "waiting" | "changed" | "ready" {
	if (!current) return "waiting";
	return read === current ? "ready" : "changed";
}

/** Ranges that need an explicit yes: any larger than a /24, and every home range of several. */
export function rangesToConfirm(
	home: readonly string[],
	tailscale: string | null,
): { cidr: string; addresses: number }[] {
	return [...home, ...(tailscale ? [tailscale] : [])]
		.map((cidr) => ({
			cidr,
			addresses: 2 ** (32 - Number(cidr.split("/")[1])),
		}))
		.filter(
			({ cidr, addresses }) =>
				addresses > 256 || (home.length > 1 && home.includes(cidr)),
		);
}

export const isOver = (run: SetupRun) =>
	run.status !== "running" && run.status !== "paused";

/** Ended for good, so the owner can undo it or start another run. */
export const isSettled = (run: SetupRun) =>
	["cancelled", "completed", "failed", "undone"].includes(run.status);

/** What the hub said when an undo stopped halfway, while finishing it is still up to the owner. */
export function interruptedUndo(view: SetupRunView): {
	text: string;
	/** The one change it was for. Without it the undo was for the whole run. */
	changeId?: string;
	name: string | null;
} | null {
	if (view.run.status === "undoing" || view.run.status === "undone")
		return null;
	const undos = view.events.filter((event) => event.type === "undo");
	const isWhole = ({ data }: SetupEvent) =>
		data.undoInterrupted === true && typeof data.changeId !== "string";
	const whole = undos.filter(isWhole).at(-1);
	const applied = view.changes.filter((item) => item.status === "applied");
	// Undoing single changes does not finish it while others are left. Knowledge can hold one this
	// list lost, so an interruption nothing followed stays open too.
	if (whole && (applied.length || whole === undos.at(-1)))
		return { text: whole.text, name: null };
	for (const { text, data } of [...undos].reverse()) {
		const change = applied.find((item) => item.id === data.changeId);
		if (data.undoInterrupted === true && change)
			return {
				text,
				changeId: change.id,
				name: changeLabel(change, view).name,
			};
	}
	return null;
}

/**
 * Everything that waits for the owner, as one sentence, or null. Every place that says nothing is
 * waiting asks this, so none can say so while something is.
 */
export function whatWaits(view: SetupRunView): string | null {
	const questions = openQuestions(view);
	const keys = questions.filter(({ kind }) => kind === "credential").length;
	const others = questions.length - keys;
	// The hub refuses the plan of a run that is, or is being, undone.
	const plan = ["undoing", "undone"].includes(view.run.status)
		? []
		: view.plans.filter((item) => item.status === "proposed");
	const choices = plan.filter((item) =>
		itemChoices(item).some((choice) => !choice.chosen),
	).length;
	const ready = plan.filter(
		(item) => planOutcome(item, item.options?.confirmDevice ?? "").applicable,
	);
	const names = ready.filter((item) => item.options?.confirmDevice).length;
	const approvals = ready.length - names;
	const undo = interruptedUndo(view) !== null;
	const held = heldForOwner(view);
	const parts = [
		undo && "an undo to finish",
		approvals && "a plan to approve",
		choices && plural(choices, "choice in the plan", "choices in the plan"),
		names && plural(names, "device name to type", "device names to type"),
		held && plural(held, "change in Hub AI", "changes in Hub AI"),
		keys && plural(keys, "key"),
		others && plural(others, "question"),
	].filter((part) => typeof part === "string");
	if (!parts.length) return null;
	if (parts.length === 1) {
		if (undo) return "The undo is not finished.";
		if (approvals) return "A plan waits for your approval.";
		if (keys)
			return `${plural(keys, "key")} ${keys === 1 ? "is" : "are"} still missing.`;
	}
	return `Waiting for you: ${parts.join(", ")}.`;
}

/** How many changes wait for the owner's decision in Hub AI. */
export const heldForOwner = (view: SetupRunView): number =>
	view.changes.filter(waitsForOwnerDecision).length;

/** Whether the owner still has something to decide in the plan itself. */
export const planWaits = (view: SetupRunView): boolean =>
	whatWaits({ ...view, questions: [], events: [], changes: [] }) !== null;

/** Headline and explanation for every run state. */
export function runStatus(view: SetupRunView): {
	title: string;
	detail: string;
} {
	const { run } = view;
	const waiting = whatWaits(view);
	const waits = waiting ?? "Nothing is waiting for you.";
	switch (run.status) {
		case "running":
			return {
				title: phaseLabels[run.phase] ?? "Setup is running",
				detail: waits,
			};
		case "paused":
			switch (run.pauseReason) {
				case "budget":
					return {
						title: "Paused at this run's limit",
						detail: "Everything found so far is saved. Allow more to continue.",
					};
				case "restart":
					return {
						title: "Interrupted",
						detail:
							"The hub restarted during setup. Everything found so far is saved. Resume to continue.",
					};
				case "knowledge":
					return {
						title: "Paused: knowledge is not available",
						// The run's own error is the same sentence for everyone; the pause itself says why.
						detail: `${view.events.filter((event) => event.type === "status").at(-1)?.text ?? "Setup cannot save what it finds."} Open Knowledge to try again, then resume here.`,
					};
				case "range":
					return {
						title: "Paused: a network is not approved",
						detail: `${run.error ?? "Ancharr may no longer contact part of this scan."} Approve it again to continue, or stop this run.`,
					};
				case "starter":
					return {
						title: "Paused: it needs an administrator",
						detail:
							run.error ??
							"Whoever started this run is no longer an administrator. If you resume it, it continues as yours.",
					};
				case "ips":
					return {
						title: "Paused to protect the scan",
						detail:
							"Your router stopped answering, which often means it is blocking the scan. Continue in slow mode, or allow the hub in your router first.",
					};
				default:
					return {
						title: "Paused",
						detail: `Everything found so far is saved. ${waits}`,
					};
			}
		case "cancelled":
			return {
				title: "Setup stopped",
				detail: ["What it recorded stays until you undo it.", waiting]
					.filter(Boolean)
					.join(" "),
			};
		case "undoing":
			return {
				title: "Undoing setup",
				detail: "Ancharr is taking back what this run recorded.",
			};
		case "undone":
			return {
				title: "Setup was undone",
				detail:
					"What it recorded is taken back, except records edited since. Run setup again whenever you like.",
			};
		case "failed":
			return {
				title: "Setup could not finish",
				detail:
					run.error ?? "Something went wrong. You can still undo its changes.",
			};
		case "completed":
			if (!view.work.some((item) => item.kind === "candidate")) {
				const silent = unanswered(view);
				const ranges = run.scope.ranges.join(", ");
				return silent > 0 && silent >= (view.progress?.hostsTotal ?? 0)
					? {
							title: "No answer",
							detail: `No address in ${ranges} answered. Devices may be there but off, or behind a firewall. Check the range and run setup again, or set up by hand.`,
						}
					: {
							title: "Nothing found",
							detail: `Setup found no service it can read in ${ranges}. Check the range and run setup again, or set up by hand.`,
						};
			}
			return {
				title: waiting ? "Setup is waiting for you" : "Setup is complete",
				detail: waiting
					? `${waiting}${openQuestions(view).length ? " Setup continues when you answer." : ""}`
					: "Your network is mapped and documented.",
			};
		// A newer hub may know more states than this page does.
		default:
			return {
				title: "Setup is busy",
				detail: "Reload this page to see what setup is doing.",
			};
	}
}

const raise = { steps: 400, tokens: 400_000, minutes: 60 };
const ceiling = { steps: 5_000, tokens: 5_000_000, minutes: 24 * 60 };

type Budget = Extract<SetupCommand, { op: "budget" }>["budget"];

/** The next budget for each limit the run reached, or null once every one is at its ceiling. */
export function moreBudget(
	run: SetupRun,
): { budget: Budget; summary: string } | null {
	const { budget, usage } = run;
	const minutes = budget.maxDurationMs / 60_000;
	const steps = Math.min(budget.maxSteps + raise.steps, ceiling.steps);
	const tokens = Math.min(budget.maxTokens + raise.tokens, ceiling.tokens);
	const time = Math.min(minutes + raise.minutes, ceiling.minutes);
	const next: Budget = {};
	const parts: string[] = [];
	if (usage.steps >= budget.maxSteps && steps > budget.maxSteps) {
		next.maxSteps = steps;
		parts.push(`${(steps - budget.maxSteps).toLocaleString("en")} more steps`);
	}
	if (usage.tokens >= budget.maxTokens && tokens > budget.maxTokens) {
		next.maxTokens = tokens;
		parts.push(
			`${(tokens - budget.maxTokens).toLocaleString("en")} more AI tokens, which your provider may charge for`,
		);
	}
	if (usage.activeMs >= budget.maxDurationMs && time > minutes) {
		next.maxDurationMinutes = Math.round(time);
		parts.push(`${Math.round(time - minutes)} more minutes`);
	}
	return parts.length ? { budget: next, summary: parts.join(" and ") } : null;
}

const changeKinds: Record<SetupChange["kind"], string> = {
	host: "Device",
	service: "Service",
	fact: "Note",
	link: "Link",
	network: "Network profile",
	provider: "Connection",
	routine: "Routine",
	check: "Check",
};

export const changeStates: Record<SetupChange["status"], string> = {
	intent: "Being recorded",
	applied: "Recorded",
	undone: "Undone",
	conflict: "Kept: changed since",
	manual: "Needs your review",
	failed: "Not recorded",
	held: "Waits for your approval in Hub AI",
	// Any administrator may have decided, and the job does not say who.
	approved: "Approved",
	declined: "Declined",
};

/** What became of one change. A state this page does not know yet stays safe. */
export const changeState = (change: SetupChange): string =>
	change.status === "failed" && change.jobStatus
		? change.jobStatus === "unverified"
			? "Sent, but Ancharr could not confirm the result"
			: `${changeStates.failed} (${change.jobStatus})`
		: // Without a proposal there is nothing to approve: the owner adds that connection.
			change.status === "held" && !change.jobId
			? "Yours to add under Connections"
			: (changeStates[change.status] ?? "Unknown state");

export interface Called {
	name: string;
	address: string | null;
	/** Not the owner's or setup's own words: shown as a quote. */
	quoted: boolean;
}

/** What the owner knows a record by, or null when nothing says it. Its id is never a name. */
export function called(view: SetupRunView, ref: string): Called | null {
	const known = view.records?.find((item) => item.ref === ref);
	if (known) {
		const name = known.address ? bareName(known.name) : known.name;
		if (known.address && ["Device", "Unidentified device"].includes(name))
			return { name: known.address, address: null, quoted: false };
		const own =
			placeholders.includes(name) ||
			Object.values<string>(driverLabels).includes(name) ||
			Object.values(knownServices).includes(name);
		return {
			name,
			address: known.address,
			quoted: !known.confirmed && !own,
		};
	}
	// Undone or removed since: where it was found still says which one it was.
	const [, kind, id] = /^(host|service):(.+)$/.exec(ref) ?? [];
	const work = view.work.find(
		({ ip, detail }) =>
			ip && id && detail[kind === "host" ? "hostId" : "serviceId"] === id,
	);
	if (!work) return null;
	if (kind === "service")
		return {
			name: serviceName(work).name,
			address: foundAt(work, view.work).place,
			quoted: false,
		};
	const device = deviceName(work);
	return device
		? { name: device.name, address: work.ip, quoted: device.from !== "owner" }
		: { name: work.ip ?? "Device", address: null, quoted: false };
}

const inWords = ({ name, address, quoted }: Called) =>
	`${quoted ? `“${name}”` : name}${address ? ` (${address})` : ""}`;

const reference =
	/\b(?:host|service|fact|link|network|routine|check):[^\s,;()]*[^\s,;().]/g;

/** Stands for a record that nothing describes any more. */
const gone = "a record that is gone";

/** An id setup made from an address. Any other bare word can be just that word. */
const madeId =
	/(?<![\w:.-])[a-z][a-z0-9-]*(?:-\d{1,3}){4}(?:-\d{1,5})?(?![\w-])/g;

/** The hub's own sentence with every record in it by name. */
const withNames = (view: SetupRunView, sentence: string) => {
	const say = (...refs: string[]) => {
		const found = refs.flatMap((ref) => called(view, ref) ?? [])[0];
		return found ? inWords(found) : gone;
	};
	return sentence
		.replace(reference, (ref) => say(ref))
		.replace(madeId, (id) => say(`service:${id}`, `host:${id}`));
};

/** One line of the activity list, in words. */
export function eventText(view: SetupRunView, event: SetupEvent): string {
	const { refs, reason } = event.data;
	if (event.type === "phase") return phaseLabels[event.phase];
	if (event.type === "change") {
		if (Array.isArray(refs))
			return `Recorded ${refs.map((ref) => withNames(view, String(ref))).join(", ")}.`;
		if (event.text === "Applied routine_configure_propose.")
			return "Changed a routine.";
		if (event.text === "Applied custom_check_propose.") return "Added a check.";
	}
	// The hub's code for why it left a record alone.
	const sentence = text(reason)
		? event.text.replace(
				`(${reason})`,
				() => `(${String(reason).replaceAll("-", " ")})`,
			)
		: event.text;
	return withNames(view, sentence);
}

/** A readable name for one recorded change, and where it is. */
export function changeLabel(
	change: SetupChange,
	view: SetupRunView,
): Called & { kind: string } {
	const after =
		change.after && typeof change.after === "object"
			? (change.after as Record<string, unknown>)
			: {};
	const driver = drivers.find((item) => item === after.driver);
	const name = driver
		? `${driverLabels[driver]}${text(after.baseUrl) ? ` at ${after.baseUrl}` : ""}`
		: (text(after.name) ?? text(after.label) ?? text(after.title));
	const kind = changeKinds[change.kind];
	const { target } = change;
	const known = called(
		view,
		["routine", "check"].includes(change.kind)
			? `${change.kind}:${target}`
			: target,
	);
	if (known) return { kind, ...known };
	const [, from, to] = /^link:(.+)->(.+):[^:]*$/.exec(target) ?? [];
	const ends = [from, to].flatMap((id) => called(view, `host:${id}`) ?? []);
	return {
		kind,
		name:
			name ??
			(ends.length === 2
				? ends.map(inWords).join(" to ")
				: `${kind}, no longer recorded`),
		address: null,
		quoted: ["link", "fact", "check"].includes(change.kind) && Boolean(name),
	};
}

export interface ItemChoice {
	key: PlanChoice;
	label: string;
	options: PlanOption[];
	chosen: PlanOption | null;
}

/** The choices one plan item has, each with what is picked now. */
export function itemChoices(item: SetupPlanItem): ItemChoice[] {
	return (Object.keys(planChoices) as PlanChoice[]).flatMap((key) => {
		const { list, label } = planChoices[key];
		const options = item.options?.[list];
		if (!options) return [];
		const chosen =
			options.find((option) => option.id === item.options?.chosen[key]) ?? null;
		return [{ key, label, options, chosen }];
	});
}

/** The connection a change goes through, for the line below its title. */
export const throughChoice = (item: SetupPlanItem): ItemChoice | undefined => {
	const key = {
		dns: "dnsProviderId",
		proxy: "proxyProviderId",
		tailscale: "tailscaleProviderId",
	}[item.system];
	return itemChoices(item).find((choice) => choice.key === key);
};

/** Open items the same pick would also fit but that do not have it yet. */
export function alsoFits(
	plans: readonly SetupPlanItem[],
	itemId: string,
	key: PlanChoice,
	optionId: PlanOption["id"],
): SetupPlanItem[] {
	const proxy = plans.find((item) => item.id === itemId)?.options?.chosen
		.proxyProviderId;
	// A device belongs to one item. Certificate and access list ids count per proxy, so the same
	// number on another proxy is something else.
	if (key === "nodeId") return [];
	const perProxy = key === "certificateId" || key === "accessListId";
	return plans.filter(
		(item) =>
			item.id !== itemId &&
			item.status === "proposed" &&
			(!perProxy || item.options?.chosen.proxyProviderId === proxy) &&
			itemChoices(item).some(
				(choice) =>
					choice.key === key &&
					choice.chosen?.id !== optionId &&
					choice.options.some((option) => option.id === optionId),
			),
	);
}

/** For each pick: the preview values that follow from it, and the picks it makes the hub redo. */
const follows: Record<
	PlanChoice,
	{ values: string[]; picks: PlanChoice[]; lists: string[] }
> = {
	dnsProviderId: { values: ["dns", "dnsServer"], picks: [], lists: [] },
	proxyProviderId: {
		values: ["proxy"],
		picks: ["certificateId", "accessListId"],
		lists: ["certificates", "accessLists"],
	},
	certificateId: { values: ["proxy"], picks: [], lists: [] },
	accessListId: { values: ["proxy"], picks: [], lists: [] },
	tailscaleProviderId: {
		values: [
			"tailnet",
			"user",
			"tags",
			"device",
			"hostname",
			"os",
			"addresses",
		],
		picks: ["nodeId"],
		lists: ["devices"],
	},
	nodeId: {
		values: ["user", "tags", "device", "hostname", "os", "addresses"],
		picks: [],
		lists: [],
	},
};

/** Everything about one item that the owner's own pick does not explain. */
function unexplained(
	item: SetupPlanItem,
	key: PlanChoice,
	firstPreview: boolean,
): string {
	const { values, picks, lists } = follows[key];
	const without = (value: unknown, names: readonly string[]) =>
		Object.entries(record(value))
			.filter(([name]) => !names.includes(name))
			.sort(([a], [b]) => a.localeCompare(b));
	const seen = ["canApply", "reason", ...values];
	const device = key === "nodeId" || key === "tailscaleProviderId";
	return JSON.stringify([
		item.system,
		item.summary,
		item.status,
		item.note,
		without(item.options?.chosen, [key, ...picks]),
		without(item.options, ["chosen", "ownerPicked", "confirmDevice", ...lists]),
		...(firstPreview
			? []
			: [
					without(item.before, seen),
					without(item.after, device ? [...seen, "effects"] : seen),
					device || item.options?.confirmDevice,
				]),
	]);
}

/**
 * Whether a new plan is only what the owner's pick on one item brings with it. Then it needs no
 * new reading; any other difference, on this item or another, does.
 */
export function onlyOwnPick(
	before: readonly SetupPlanItem[],
	after: readonly SetupPlanItem[],
	itemId: string,
	key: PlanChoice,
): boolean {
	return (
		before.length === after.length &&
		before.every((old, index) => {
			const next = after[index];
			if (old.id !== next.id) return false;
			if (old.id !== itemId)
				return JSON.stringify(old) === JSON.stringify(next);
			const first = !old.after;
			return unexplained(old, key, first) === unexplained(next, key, first);
		})
	);
}

/**
 * What the hub would do with one plan item. `canApply` is false when it cannot make the change;
 * an item that still needs a choice or a typed device name is not part of an approval.
 */
export function planOutcome(
	item: SetupPlanItem,
	typed = "",
): {
	label: string;
	good: boolean;
	applicable: boolean;
	reason: string | null;
} {
	const after = record(item.after);
	const blocked = item.status === "proposed" && after.canApply === false;
	const labels: Record<SetupPlanItem["status"], string> = {
		proposed: "Proposed",
		approved: "Approved",
		rejected: "Declined",
		applying: "Changing now",
		applied: "Done",
		unverified: "Result not known",
		failed: "Failed",
		manual: "Yours to do",
	};
	const open = item.status === "proposed";
	const undecided = open && itemChoices(item).some((choice) => !choice.chosen);
	const device = item.options?.confirmDevice;
	const unnamed = open && Boolean(device) && typed !== device;
	return {
		label: undecided
			? "Needs a choice"
			: blocked
				? "Cannot apply"
				: unnamed
					? "Needs the device name"
					: (labels[item.status] ?? "Unknown state"),
		good: ["applied", "approved", "applying"].includes(item.status),
		applicable:
			open &&
			item.ready !== false &&
			after.canApply === true &&
			!undecided &&
			!unnamed,
		reason:
			item.reason ??
			text(after.reason) ??
			(item.status === "unverified"
				? "The change was sent, but Ancharr could not confirm the result. Look in that system before you change anything there."
				: null),
	};
}

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const isUntrusted = (value: unknown) =>
	record(value).untrusted === true && typeof record(value).text === "string";

const isEmpty = (value: unknown) =>
	value === null || (Array.isArray(value) && !value.length);

const words = (value: unknown): string =>
	isEmpty(value)
		? "none"
		: Array.isArray(value)
			? value.map(words).join(", ")
			: isUntrusted(value)
				? String(record(value).text)
				: typeof value === "object"
					? JSON.stringify(value)
					: String(value);

/** Values the hub worked out itself. Anything else in a plan may be another system's text. */
const hubFields: Record<string, string> = {
	zone: "private zone",
	fqdn: "name",
	recordIp: "address",
	upstream: "forwards to",
	forwardTo: "forward to",
	name: "name",
	type: "type",
	value: "value",
	address: "address",
	tag: "tag",
	dns: "DNS",
	proxy: "proxy",
	tailscaleProviderId: "Tailscale connection",
};
const otherFields: Record<string, string> = {
	user: "Tailscale user",
	hostname: "host name",
	os: "system",
};

export interface PlanField {
	label: string;
	value: string;
	/** May be text from another system: shown as a quote. */
	quoted: boolean;
}

/** Label and value for everything in a plan's before or after, so nothing in it is hidden. */
export function planFields(value: unknown, prefix = ""): PlanField[] {
	return Object.entries(record(value)).flatMap(([key, entry]): PlanField[] => {
		if (entry === undefined) return [];
		// Shown as the item's status and reason instead.
		if (!prefix && (key === "canApply" || key === "reason")) return [];
		const own = Object.hasOwn(hubFields, key);
		const label = `${prefix && `${prefix} `}${
			own
				? hubFields[key]
				: Object.hasOwn(otherFields, key)
					? otherFields[key]
					: key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
		}`;
		if (
			entry &&
			typeof entry === "object" &&
			!Array.isArray(entry) &&
			!isUntrusted(entry)
		)
			return planFields(entry, label);
		return [
			{
				label,
				value: words(entry),
				// "None" is the hub's word, not something with that name.
				quoted: !isEmpty(entry) && (!own || isUntrusted(entry)),
			},
		];
	});
}

export interface PlanSideText {
	/** What the hub knows how to say in a sentence. */
	lines: string[];
	/** The rest, by name. */
	fields: PlanField[];
}

const dnsNow: Record<string, (name: string) => string> = {
	create: (name) => `${name} does not exist yet`,
	matching: (name) => `${name} already points to the right address`,
	conflict: (name) => `${name} is already used for something else`,
};
const proxyNow: Record<string, (name: string) => string> = {
	off: () => "No reverse proxy is part of this change",
	create: (name) => `The proxy has no entry for ${name} yet`,
	matching: (name) => `The proxy already forwards ${name} as planned`,
	conflict: (name) => `The proxy already has a different entry for ${name}`,
};

/** One plan item's before and after in words. A value without a sentence stays a named field. */
export function planWords(item: SetupPlanItem): {
	now: PlanSideText;
	after: PlanSideText;
} {
	// The owner enters these, so they stay exact values.
	if (item.status === "manual")
		return {
			now: { lines: [], fields: [] },
			after: { lines: [], fields: planFields(item.after) },
		};
	const before = { ...record(item.before) };
	const after = { ...record(item.after) };
	const now: string[] = [];
	const next: string[] = [];
	const { fqdn, recordIp, upstream, effects, tag, accessListNote } = after;
	const { dns, proxy } = before;
	const server = record(before.dnsServer);
	const servers: PlanField[] = [];
	if (typeof server.name === "string") {
		servers.push({
			label:
				server.authoritative === true
					? "DNS server in charge"
					: "DNS server, not in charge of this zone",
			value: server.name,
			quoted: true,
		});
		delete before.dnsServer;
	}
	const will = after.canApply === false ? "would" : "will";
	if (typeof fqdn === "string") {
		if (typeof dns === "string" && Object.hasOwn(dnsNow, dns)) {
			now.push(dnsNow[dns](fqdn));
			delete before.dns;
		}
		if (typeof proxy === "string" && Object.hasOwn(proxyNow, proxy)) {
			now.push(proxyNow[proxy](fqdn));
			delete before.proxy;
		}
		if (typeof recordIp === "string") {
			next.push(
				dns === "matching"
					? `${fqdn} keeps pointing to ${recordIp}`
					: `${fqdn} ${will} point to ${recordIp}`,
			);
			delete after.fqdn;
			delete after.recordIp;
		}
		if (typeof upstream === "string") {
			next.push(
				proxy === "off"
					? `The service itself answers at ${upstream}`
					: `The proxy ${will} forward ${fqdn} to ${upstream}`,
			);
			delete after.upstream;
		}
	}
	const tailnet = record(before.tailnet);
	if (before.tailnet === null) delete before.tailnet;
	else if (typeof tailnet.name === "string") {
		// Already on the card as the chosen connection, unless its name changed since.
		if (
			!itemChoices(item).some(
				({ key, chosen }) =>
					key === "tailscaleProviderId" &&
					chosen?.id === tailnet.id &&
					chosen?.label.text.startsWith(String(tailnet.name)),
			)
		)
			servers.push({
				label: "Tailscale connection",
				value: `${tailnet.name} (ID ${tailnet.id})`,
				quoted: true,
			});
		delete before.tailnet;
	}
	if (Array.isArray(before.tags) && !before.tags.length) {
		now.push("The device has no tags");
		delete before.tags;
	}
	if (typeof accessListNote === "string") {
		next.push(accessListNote);
		delete after.accessListNote;
	}
	if (typeof tag === "string") {
		next.push(`The device ${will} get the tag ${tag}`);
		delete after.tag;
	}
	if (Array.isArray(effects)) {
		next.push(...effects.map(words));
		delete after.effects;
	}
	return {
		now: { lines: now, fields: [...servers, ...planFields(before)] },
		after: { lines: next, fields: planFields(after) },
	};
}

/** Chosen values the card has no list for, so the owner still sees them. */
export const otherPicks = (item: SetupPlanItem): PlanField[] =>
	planFields(
		Object.fromEntries(
			Object.entries(item.options?.chosen ?? {}).filter(
				([key, value]) =>
					value !== null && !itemChoices(item).some((c) => c.key === key),
			),
		),
	);

/** One plan item as the owner would say it, or the hub's own summary when it names no record. */
export function planTitle(
	item: SetupPlanItem,
	work: readonly SetupWork[],
): string {
	const input = record(item.input);
	const after = record(item.after);
	const about = (key: "serviceId" | "hostId", id: unknown) =>
		typeof id === "string"
			? work.find((entry) => entry.ip && entry.detail[key] === id)
			: undefined;
	if (item.system === "tailscale") {
		const device = item.options?.confirmDevice ?? text(after.device);
		const host = about("hostId", input.hostId);
		const named = device ? `“${device}”` : host?.ip;
		return named ? `Mark ${named} as a NAS in Tailscale` : item.summary;
	}
	const name = text(after.fqdn) ?? text(after.name) ?? text(input.label);
	const service = about("serviceId", input.targetId);
	const host = about("hostId", input.targetId);
	const target =
		input.targetType === "host"
			? host && `the device at ${host.ip}`
			: service &&
				(isUnidentified(service)
					? `the service at ${foundAt(service, work).place}`
					: serviceName(service).name);
	return name && target ? `Give ${target} the name ${name}` : item.summary;
}

/** What a run found: services it can name, and the rest, which are only known as devices. */
export function foundCounts(view: SetupRunView): {
	services: number;
	unknown: number;
} {
	const found = view.work.filter(
		(item) => item.kind === "candidate" && item.ip && item.status !== "skipped",
	);
	const unknown = found.filter(isUnidentified);
	return {
		// Naming a device does not make what answers there a service.
		services: found.filter(
			(item) => !isUnidentified(item) && !isNamedOnly(item),
		).length,
		unknown: new Set(unknown.map(({ ip, detail }) => detail.hostHeader ?? ip))
			.size,
	};
}

/** How many devices told what they are, and how many answered but stay unknown. */
export function toldCounts(view: SetupRunView): {
	told: number;
	silent: number;
} {
	// A device nobody asked did not keep anything back.
	const devices = (view.devices ?? []).filter(({ asked }) => asked);
	const told = devices.filter((detail) => saysItIs({ detail: { ...detail } }));
	const known = new Set([
		...told.map(({ ip }) => ip),
		...view.work
			.filter((item) => item.kind === "candidate" && !isUnidentified(item))
			.map(({ ip }) => ip),
	]);
	return {
		told: told.length,
		silent: devices.filter(
			({ ip, device }) => !known.has(ip) && !device?.confirmed,
		).length,
	};
}

export interface DeviceKnowledge {
	/** What runs on it is recognized, or the owner named it. */
	identified: number;
	/** It has a name, says itself what it is, or something else only suggests it. */
	partly: number;
	/** Nothing but an address. */
	unknown: number;
	/** The unknown ones by what they do, with what helps next. */
	groups: { count: number; what: string; step: string }[];
}

/** How well a run knows each device that answered. */
export function deviceKnowledge(view: SetupRunView): DeviceKnowledge {
	const work = view.work.filter(
		(item) =>
			item.kind === "candidate" &&
			item.ip &&
			item.status !== "skipped" &&
			// Behind a name the address is the proxy's.
			!item.detail.hostHeader,
	);
	// One device can answer at several addresses; its record says so.
	const devices = new Map<string, { ips: Set<string>; known: Known[] }>();
	const add = (ip: string, one: Known) => {
		const key = text(record(one.detail.device).id) ?? ip;
		const { ips, known } = devices.get(key) ?? { ips: new Set(), known: [] };
		devices.set(key, { ips: ips.add(ip), known: [...known, one] });
	};
	for (const { ip, ...detail } of view.devices ?? []) add(ip, { detail });
	for (const item of work) add(`${item.ip}`, item);
	// The owner said to ignore what was found there.
	const ignored = new Set(
		view.work
			.filter(
				// Setup itself skips what it found elsewhere, and what is behind a proxy's name.
				({ kind, status, detail }) =>
					kind === "candidate" &&
					status === "skipped" &&
					!detail.sameAs &&
					!detail.hostHeader,
			)
			.map(({ ip }) => ip),
	);
	const counts = { identified: 0, partly: 0, web: 0, silent: 0 };
	for (const { ips, known } of devices.values()) {
		const services = work.filter((item) => ips.has(`${item.ip}`));
		const names = known.flatMap((one) => deviceName(one) ?? []);
		if (
			services.some((item) => !isUnidentified(item)) ||
			names.some(({ from }) => from === "owner")
		)
			counts.identified++;
		else if (
			names.length ||
			known.some(saysItIs) ||
			[...ips].some((ip) => ignored.has(ip)) ||
			services.some((item) => possibleServices(item).length)
		)
			counts.partly++;
		else if (services.length) counts.web++;
		else counts.silent++;
	}
	const { identified, partly, web, silent } = counts;
	return {
		identified,
		partly,
		unknown: web + silent,
		groups: [
			{
				count: web,
				what: "with something running that Ancharr does not recognize",
				step: "Open the address in your browser. The page often says what it is, and you can then name the device here.",
			},
			{
				count: silent,
				what: "that answered without telling what they are",
				step: "Your router or DNS server often knows their names. If you use UniFi, OPNsense, Pi-hole, AdGuard Home or Technitium and it is not connected yet, connect it under Connections and Ancharr reads them. Otherwise look the address up in your router's device list.",
			},
		].filter(({ count }) => count > 0),
	};
}

/** What a conclusion rests on, in the hub's fixed words. */
export function restsOn(item: SetupWork): string[] {
	const { evidence: entries } = item.detail;
	return Array.isArray(entries)
		? [...new Set(entries.flatMap((entry) => text(record(entry).text) ?? []))]
		: [];
}

/** Conclusions the run drew earlier that no longer hold. */
export const closedFindings = (view: SetupRunView): SetupWork[] =>
	view.work.filter(
		(item) => item.kind === "assessment" && item.status === "done",
	);

/** Conclusions that still hold; the hub marks the others done. */
export const findings = (view: SetupRunView): SetupWork[] =>
	view.work.filter(
		(item) => item.kind === "assessment" && item.status !== "done",
	);

/** Targets setup deliberately leaves without a name or proxy. */
export const keptPrivate = (view: SetupRunView) =>
	findings(view).filter((item) => item.detail.keptPrivate === true);

/** What the run left out because it reached one of its limits. */
export const limitNotes = (view: SetupRunView): string[] =>
	view.events.flatMap((event) => (event.data.limit ? [event.text] : []));

/** What was concluded, and about what. The target and the names may be network text. */
export function assessment(
	item: SetupWork,
	view: SetupRunView,
): {
	target: Called | null;
	conclusion: string;
	names: string[];
} {
	const { names, reason, summary, target } = item.detail;
	// The list of these says it in its heading.
	const why =
		text(reason)?.replace(/^Kept private on purpose: (.)/, (_, first: string) =>
			first.toUpperCase(),
		) ?? null;
	const about = text(target) ?? item.ip;
	return {
		target:
			why && about
				? (called(view, about) ?? {
						name: withNames(view, about),
						address: null,
						quoted: true,
					})
				: null,
		// The label is cut short; these are the full text.
		conclusion: withNames(view, why ?? text(summary) ?? item.label),
		names: Array.isArray(names)
			? names.flatMap((name) => (isUntrusted(name) ? [words(name)] : []))
			: [],
	};
}

const knowledgeKinds: readonly SetupChange["kind"][] = [
	"host",
	"service",
	"fact",
	"link",
	"network",
];

/** Knowledge is undone per step: the other changes that undoing this one takes along. */
export function undoneTogether(
	changes: readonly SetupChange[],
	change: SetupChange,
): SetupChange[] {
	const { step } = record(change.after);
	return typeof step === "string" && knowledgeKinds.includes(change.kind)
		? changes.filter(
				(other) =>
					other.id !== change.id &&
					other.status === "applied" &&
					knowledgeKinds.includes(other.kind) &&
					record(other.after).step === step,
			)
		: [];
}

export interface RelationText {
	key: string;
	/** Words around the domain name, which is network text and shown as a quote. */
	before: string;
	name: string | null;
	after: string;
	inferred: boolean;
}

export interface MapRelations {
	/** Lines between two places on the map. */
	lines: { key: string; from: string; to: string; inferred: boolean }[];
	/** The same relations in words, by place. */
	at: Map<string, RelationText[]>;
	/** Relations with neither end on the map. */
	elsewhere: RelationText[];
}

type Phrase = (other: string, named: boolean) => [string, string?];
/** Each relation as read from where it starts, and from where it ends. */
const phrases: Record<SetupRelation["kind"], { out: Phrase; in: Phrase }> = {
	proxy: {
		out: (o, named) =>
			named ? ["Forwards ", ` to ${o}`] : [`Forwards to ${o}`],
		in: (o, named) =>
			named ? ["", ` leads here through ${o}`] : [`Reached through ${o}`],
	},
	dns: {
		out: (o, named) =>
			named ? ["Points ", ` to ${o}`] : [`Points names to ${o}`],
		in: (o, named) =>
			named
				? ["", ` points here, set in ${o}`]
				: [`Names set in ${o} point here`],
	},
	vpn: {
		out: (o) => [`Carries Tailscale traffic to ${o}`],
		in: (o) => [`Reachable over Tailscale through ${o}`],
	},
	network: {
		out: (o) => [`Connects to ${o}`],
		in: (o) => [`Connected from ${o}`],
	},
	storage: {
		out: (o) => [`Keeps its data on ${o}`],
		in: (o) => [`Holds data for ${o}`],
	},
	media: { out: (o) => [`Sends to ${o}`], in: (o) => [`Receives from ${o}`] },
	"runs-on": { out: (o) => [`Runs on ${o}`], in: (o) => [`Runs ${o}`] },
};

export const hostPlace = (ip: string) => `host:${ip}`;
export const servicePlace = (work: SetupWork) => `service:${work.id}`;

/** Every relation as a line on the map and in words at both ends. */
export function mapRelations(view: SetupRunView): MapRelations {
	const shown = view.work.filter(
		(item) => item.kind === "candidate" && item.ip && item.status !== "skipped",
	);
	const place = (id: string) => {
		const service = shown.find((item) => item.detail.serviceId === id);
		if (service)
			return {
				at: servicePlace(service),
				ip: service.ip,
				label: `${serviceName(service).name} (${text(service.detail.hostHeader) ?? service.ip})`,
			};
		const host = shown.find((item) => item.detail.hostId === id);
		const known = called(view, `service:${id}`) ?? called(view, `host:${id}`);
		if (!host?.ip)
			return { at: null, ip: null, label: known ? inWords(known) : gone };
		return {
			at: hostPlace(host.ip),
			ip: host.ip,
			label: deviceName(host) && known ? inWords(known) : host.ip,
		};
	};
	const result: MapRelations = { lines: [], at: new Map(), elsewhere: [] };
	for (const relation of view.relations ?? []) {
		const phrase = phrases[relation.kind];
		const from = place(relation.from);
		const to = place(relation.to);
		// A service drawn inside its own device already says where it runs.
		if (
			!phrase ||
			(relation.kind === "runs-on" && from.ip && from.ip === to.ip)
		)
			continue;
		const name = relation.name?.text ?? null;
		const { inferred } = relation;
		const key = [relation.from, relation.to, relation.kind, name].join("|");
		const say = (which: Phrase, other: string): RelationText => {
			const [before, after = ""] = which(other, name !== null);
			return { key, before, name: after ? name : null, after, inferred };
		};
		if (from.at && to.at && from.at !== to.at) {
			// Many names between the same two places are one line, solid if any is recorded.
			const line = result.lines.find(
				(item) => item.from === from.at && item.to === to.at,
			);
			if (line) line.inferred &&= inferred;
			else result.lines.push({ key, from: from.at, to: to.at, inferred });
		}
		if (from.at)
			result.at.set(from.at, [
				...(result.at.get(from.at) ?? []),
				say(phrase.out, to.label),
			]);
		if (to.at)
			result.at.set(to.at, [
				...(result.at.get(to.at) ?? []),
				say(phrase.in, from.label),
			]);
		if (!from.at && !to.at && (from.label !== gone || to.label !== gone)) {
			const text = say(phrase.out, to.label);
			result.elsewhere.push({
				...text,
				before: `${from.label}: ${text.before}`,
			});
		}
	}
	return result;
}
