import { isIP } from "node:net";
import { ActionFailure } from "#/lib/actions/journal.server";
import {
	knownDevices,
	listPublicProviders,
} from "#/lib/adapters/registry.server";
import {
	categories,
	dash,
	nasServices,
	slug,
} from "#/lib/ai/setup-agent/tools.server";
import {
	deviceAt,
	isRandomMac,
	type KnownDevice,
	macAddress,
	macsByAddress,
} from "#/lib/discovery/identity";
import type { DiscoveryResult } from "#/lib/discovery/types";
import {
	AGENT_CHANGE_ACTION,
	type AgentChanges,
	EvidenceMismatch,
	mayFollow,
	prepareAgentChange,
	recordRows,
	writeAgentKnowledge,
} from "#/lib/kb/akb/agent-lane.server";
import { previewAgentUndo } from "#/lib/kb/akb/agent-undo.server";
import { sha } from "#/lib/kb/akb/changes.server";
import { recallMemory } from "#/lib/kb/akb/memory.server";
import { proposePrimaryAction } from "#/lib/kb/akb/review.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	exportKnowledgeBase,
	KnowledgeValidationError,
} from "#/lib/kb/engine.server";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import { readApps } from "./apps.server";
import {
	buildChange,
	type ChangeSpec,
	describeChange,
	memoryId,
} from "./change.server";
import {
	addressesOf,
	compare,
	type Drift,
	isSharedMac,
	type Macs,
	serviceLabel,
	traitsOf,
} from "./drift";
import { type Approval, keepObservations } from "./look.server";
import { ownedRecords, plainNames, spoken, whereMoved } from "./naming.server";
import type { Sighting } from "./sightings";
import {
	addEvent,
	answerRun,
	ask,
	decline,
	eventsSince,
	forgetRemoved,
	forgetSightings,
	isDeclined,
	openIntents,
	openQuestions,
	readQuestion,
	readRemoved,
	readSightings,
	readState,
	readWatch,
	saveRemoved,
	saveSightings,
	searchSince,
	settleEvent,
	setupWrites,
	withdrawQuestion,
	writeState,
} from "./store.server";
import {
	placed,
	type RemovedDevice,
	type Reported,
	sentence,
	thresholds,
} from "./types";
import { connectedHosts } from "./workflows";

/** What one pass knows and may do. */
export interface Pass {
	runId: string;
	now: Date;
	allowed: Approval | null;
	signal: AbortSignal;
	/** Throws when the pass lost its lease, setup started or the owner changed the ranges. */
	proceed: () => void;
	/** When the next heartbeat is due, in milliseconds. The look of this pass ends by then. */
	until: number;
	/** Whether that moment has come, so this pass ends where it can go on later. */
	isDue: () => boolean;
	/** Notes and questions wait for another pass: first the alarm, then the bookkeeping. */
	light?: true;
	/** It gave way before all differences were written. */
	cutShort?: true;
	/** What this pass saw itself. Only that is evidence. */
	results: DiscoveryResult[];
	/** The device check reached every address it set out to check. */
	checked?: true;
	/** It did not reach all of them yet, but some more. The next pass goes on. */
	further?: true;
	/** The heartbeat got to every device it set out to ask. */
	watched?: true;
	/** More new devices than Ancharr records in one go. */
	crowded?: true;
	/** What connected servers know about devices, read once. */
	devices?: KnownDevice[];
	macsNow?: Macs["now"];
	/** Devices that should always be on and got a new address in their record. */
	moved?: { key: string; hostId: string; to: string }[];
}

const devicesOf = (pass: Pass): KnownDevice[] => {
	pass.devices ??= knownDevices(pass.now);
	return pass.devices;
};
export const macsOf = (pass: Pass): Macs["now"] => {
	pass.macsNow ??= macsByAddress(devicesOf(pass));
	return pass.macsNow;
};

function reportedNames(row: Sighting | undefined): Reported[] {
	return (row?.names ?? [])
		.slice(0, 2)
		.map((text) => ({ untrusted: true, text: text.slice(0, 80) }));
}

interface Publication {
	key: string;
	/** What the owner reads once it is written. */
	text: string;
	reported?: Reported[];
	changes: AgentChanges;
	/** The address each record was seen on, by reference. */
	seenAt?: Record<string, string>;
	/** Names its records had before, and the address the device they lead to has now. */
	names?: ReadonlyMap<string, string>;
}

/** Another process can be writing knowledge at the same moment. That passes quickly. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
	for (let left = 3; ; left--)
		try {
			return await work();
		} catch (error) {
			if (!(error instanceof KnowledgeUnavailable) || left <= 1) throw error;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
}

/**
 * One step of a pass. While another process keeps writing, it is left for the next pass and the
 * rest goes on. Knowledge that is really closed also refuses the next read, which ends the pass.
 */
export async function step(work: () => Promise<unknown>): Promise<void> {
	try {
		await work();
	} catch (error) {
		if (!(error instanceof KnowledgeUnavailable) && !isRefused(error))
			throw error;
		tellInvalid(error);
	}
}

/** Knowledge that finds a record invalid means a fault in Ancharr. The log names it once a day. */
function tellInvalid(error: unknown): void {
	if (!(error instanceof KnowledgeValidationError)) return;
	const today = new Date().toISOString().slice(0, 10);
	if (readState("invalid", "") === today) return;
	writeState("invalid", today);
	// Its message can carry a recorded name, so the log says only what kind of error it is.
	console.error(
		"[ancharr] A curator record was refused: KnowledgeValidationError",
	);
}

/** One change that is refused, for instance because the owner said no to it today, ends no pass. */
const isRefused = (error: unknown) =>
	error instanceof KnowledgeValidationError ||
	(error instanceof ActionFailure && error.status === 409);

/**
 * Write through the agent lane as the curator. The intent is stored first, so a crash between the
 * write and its line in the summary is settled by the next pass.
 */
export async function publish(
	pass: Pass,
	{ key, text, reported = [], changes, seenAt = {}, names }: Publication,
): Promise<"published" | "held" | "nothing"> {
	pass.proceed();
	const observations = new Map(
		pass.results.flatMap((r) => r.observations.map((o) => [o.id, o.ip])),
	);
	const evidence = Object.fromEntries(
		Object.entries(seenAt).map(([ref, ip]) => [
			ref,
			[...observations]
				.flatMap(([id, at]) => (at === ip ? [id] : []))
				.slice(0, 20),
		]),
	);
	const stepName = `w-${sha([key, changes]).slice(0, 24)}`;
	const intent = addEvent({
		runId: pass.runId,
		at: pass.now,
		level: "intent",
		driftKey: key,
		step: stepName,
		text,
		reported,
	});
	let result: Awaited<ReturnType<typeof writeAgentKnowledge>>;
	try {
		// The step's name makes a second attempt safe: one that was saved is only read back.
		result = await patiently(() =>
			writeAgentKnowledge({
				agent: "curator",
				runId: pass.runId,
				step: stepName,
				changes,
				evidence,
				observations,
				scope: { ranges: pass.allowed?.ranges ?? [], ...(names && { names }) },
			}),
		);
	} catch (error) {
		// The lane refused the whole write, so nothing was saved. The next pass tries again.
		if (
			!(error instanceof KnowledgeValidationError) &&
			!(error instanceof EvidenceMismatch)
		)
			throw error;
		tellInvalid(error);
		settleEvent(intent, false);
		return "nothing";
	}
	const published = result.entries.some((e) => e.outcome === "published");
	settleEvent(intent, published);
	// The owner removed or undid this record before. That was an answer.
	if (result.entries.some(({ reason }) => reason === "removed"))
		decline(key, pass.now);
	if (published) {
		const cited = new Set(Object.values(evidence).flat());
		for (const seen of pass.results) keepObservations(seen, cited);
		return "published";
	}
	return result.entries.some(
		({ outcome, reason }) => outcome === "held" && reason !== "removed",
	)
		? "held"
		: "nothing";
}

/** Writes an interrupted pass made but did not get to report, and those it never made. */
export async function settleIntents(): Promise<void> {
	for (const { id, runId, step: name } of openIntents())
		await step(async () =>
			settleEvent(
				id,
				name !== null &&
					(await previewAgentUndo({ runId, step: name })).length > 0,
			),
		);
}

/**
 * File a change as a normal proposal of Ancharr itself. It speaks for no person, any administrator
 * may decide it, and filing changes nothing.
 */
async function fileProposal(
	runId: string,
	changes: KnowledgeArchive,
): Promise<string> {
	const input = { runId, changes };
	const { id } = await proposePrimaryAction(
		() => ({
			action: AGENT_CHANGE_ACTION,
			version: 1,
			actor: "hub-ai",
			input,
			expiresInMs: thresholds.questionMs,
			...prepareAgentChange(input),
		}),
		null,
	);
	return id;
}

/** Ask the owner about one change, unless they answered before. Never more than one open question each. */
export async function askOwner(
	pass: Pass,
	key: string,
	spec: ChangeSpec,
	title: string,
	why: string,
): Promise<void> {
	if (isDeclined(key)) return;
	const held = readQuestion(key);
	if (held?.status === "answered" || held?.status === "lapsed") return;
	if (!held) {
		const answered = await recallMemory({
			questionId: memoryId(key),
			limit: 1,
		});
		if (answered.some(({ from }) => from === "owner"))
			return decline(key, pass.now);
	}
	const archive = await exportKnowledgeBase();
	const change = buildChange(spec, archive);
	const shown =
		change &&
		describeChange(
			change,
			archive,
			plainNames(new Map(spec.type === "move" ? [[spec.hostId, null]] : [])),
		);
	if (!change || !shown) return;
	if (held?.status === "open" && held.hash === shown.hash) return;
	pass.proceed();
	if (setupWrites()) return;
	let jobId: string | null = null;
	if (!change.retire.length)
		try {
			jobId = await fileProposal(answerRun(shown.hash), change.patch);
		} catch (error) {
			if (!isRefused(error)) throw error;
			tellInvalid(error);
			// Not now. A later pass asks again, and an older version of the question is out of date.
			if (held?.status === "open") withdrawQuestion(held);
			return;
		}
	// The records changed since it was asked. The old proposal must not be approved any more.
	if (held?.status === "open" && held.jobId !== jobId) withdrawQuestion(held);
	ask(
		{
			key,
			spec,
			title,
			why,
			jobId,
			...shown,
		},
		pass.now,
		spec.type === "refile",
	);
}

/** Questions that stand and fall with a difference the last look saw. */
export const fromDrift = /^(?:moved|absent|returned|service):/;

/** Withdraw questions whose reason is gone, and bring the others up to date. */
export async function refreshQuestions(
	pass: Pass,
	current: ReadonlySet<string>,
): Promise<void> {
	const archive = await exportKnowledgeBase();
	for (const question of openQuestions()) {
		if (pass.isDue()) {
			pass.cutShort = true;
			return;
		}
		const { key, title, why } = question;
		const spec = question.spec as ChangeSpec;
		const change = buildChange(spec, archive);
		if (
			(fromDrift.test(key) && !current.has(key)) ||
			!change ||
			!describeChange(change, archive)
		)
			withdrawQuestion(question);
		else await step(() => askOwner(pass, key, spec, title, why));
	}
}

/** Withdraw questions about records the owner removed while the pass was at work. */
export function withdrawGone(archive: KnowledgeArchive): void {
	for (const question of openQuestions()) {
		const change = buildChange(question.spec as ChangeSpec, archive);
		if (!change || !describeChange(change, archive)) withdrawQuestion(question);
	}
}

const bareFacts = (facts: KnowledgeArchive["facts"]) =>
	facts.map(({ source: _source, confidence: _confidence, ...fact }) => fact);

function freeId(wanted: string, taken: ReadonlySet<string>): string {
	let id = wanted;
	for (let n = 2; taken.has(id); n++) id = `${wanted}-${n}`;
	return id;
}

function serviceRecord(
	archive: KnowledgeArchive,
	ip: string,
	port: number,
	sight: Sighting["ports"][string],
	host: string,
) {
	const service = sight.service ?? "";
	return {
		id: freeId(
			`${slug(service)}-${dash(ip)}-${port}`,
			new Set(archive.inventory.services?.map(({ id }) => id)),
		),
		name: serviceLabel(sight),
		category: categories[service] ?? "Other",
		host,
		ip,
		port,
		url: `${sight.scheme}://${ip}:${port}`,
	};
}

/** Whether the lane would refuse any of these because a record of that id was removed. */
async function wasRemoved(pass: Pass, changes: AgentChanges): Promise<boolean> {
	try {
		const { entries } = await writeAgentKnowledge({
			agent: "curator",
			runId: pass.runId,
			step: `dry-${sha(changes).slice(0, 24)}`,
			changes,
			scope: { ranges: pass.allowed?.ranges ?? [] },
			dryRun: true,
		});
		return entries.some(({ reason }) => reason === "removed");
	} catch (error) {
		// The write itself meets the same refusal and deals with it.
		if (error instanceof KnowledgeValidationError) return false;
		throw error;
	}
}

async function recordDevice(
	pass: Pass,
	key: string,
	row: Sighting,
	archive: KnowledgeArchive,
) {
	const { ip } = row;
	const known = Object.entries(row.ports).filter(
		([, p]) =>
			p.misses === 0 && p.service && p.confidence >= thresholds.confidence,
	);
	const nas = known.some(
		([, { service }]) => service && nasServices.has(service),
	);
	// What the home's own servers call it. Network text, so the line about it only quotes it.
	// A name from before this device answered can be that of whoever had the address then.
	const called = deviceAt(devicesOf(pass), ip, {
		since: row.upSince,
	})?.name;
	const plain = nas
		? `NAS at ${ip}`
		: known.length
			? `Device at ${ip}`
			: `Unidentified device at ${ip}`;
	const name = called ?? plain;
	const taken = new Set(archive.inventory.hosts?.map(({ id }) => id));
	const made = (n: number) => {
		const end = n > 1 ? `-${n}` : "";
		const hostId = freeId(`host-${dash(ip)}${end}`, taken);
		const services = known.map(([port, sight]) => {
			const service = serviceRecord(archive, ip, Number(port), sight, hostId);
			return { ...service, id: `${service.id}${end}` };
		});
		return {
			hosts: [
				{
					id: hostId,
					name,
					role: nas ? "NAS" : UNKNOWN_KIND,
					ip,
					status: "unverified",
					...(services[0] && { url: services[0].url }),
				},
			],
			services,
		};
	};
	// An id that was removed once stays free for its undo, so another device gets one of its own.
	let changes = made(1);
	for (let n = 2; n <= 50 && (await wasRemoved(pass, changes)); n++)
		changes = made(n);
	const {
		hosts: [{ id: hostId }],
		services,
	} = changes;
	await publish(pass, {
		key,
		text: `New device at ${ip}${services.length ? ` with ${[...new Set(services.map((s) => s.name))].join(", ")}` : ", not identified"}. Recorded ${called ? "under the name your network knows it by" : `as "${plain}"`}.`,
		reported: [
			...(called ? [{ untrusted: true as const, text: called }] : []),
			...reportedNames(row).filter(({ text }) => text !== called),
		],
		changes,
		seenAt: {
			[`host:${hostId}`]: ip,
			...Object.fromEntries(services.map(({ id }) => [`service:${id}`, ip])),
		},
	});
}

async function recordMove(
	pass: Pass,
	d: Extract<Drift, { kind: "moved" }>,
	archive: KnowledgeArchive,
	owned: ReadonlySet<string>,
) {
	const { hostId, from, to } = d;
	const change = buildChange({ type: "move", hostId, from, to }, archive);
	const name = spoken(archive, whereMoved([d])).inventory.hosts?.find(
		({ id }) => id === hostId,
	)?.name;
	if (!change || !name) return;
	const rows = recordRows(change.patch);
	const refs = rows.map(({ ref }) => ref);
	const { hosts, services = [] } = change.patch.inventory;
	// A device and its services move together or not at all. A key alone may be a restored backup, and
	// a name and a page can be copied, so then nothing changes before the owner says so.
	const written =
		d.sure &&
		(await mayFollow(
			rows.flatMap(({ ref, key }) => (owned.has(ref) ? [] : [key])),
		))
			? await publish(pass, {
					key: d.key,
					text: `${name} moved to ${to}, which shows ${d.proof}. Its record${services.length ? ` and ${services.length} of its services` : ""} now say so. A restored copy of it would look the same, so undo this if that is another device.`,
					reported: reportedNames(readSightings().get(to)),
					changes: { hosts, ...(services.length && { services }) },
					seenAt: Object.fromEntries(refs.map((ref) => [ref, to])),
					names: namesOf(archive, new Set(refs), to),
				})
			: "held";
	if (written === "published") {
		if (d.usuallyOn)
			pass.moved = [...(pass.moved ?? []), { key: d.key, hostId, to }];
		if (d.taken) welcomeStranger(pass, from);
	}
	const why = d.sure
		? "A person gave this record its address"
		: d.by === "key"
			? "None of its services proved to be there, and a restored backup or a copy would show the same key"
			: d.by === "mac"
				? "A MAC address can be copied, and either none of its services proved to be there or no server saw the device itself there"
				: "Both can be copied";
	if (written === "held")
		await askOwner(
			pass,
			d.key,
			{
				type: "move",
				hostId,
				from,
				to,
				notes: true,
			},
			`Did ${name} move to ${d.to}?`,
			`It stopped answering at ${d.from}, and ${d.to} now shows ${d.proof}. ${why}, so Ancharr did not change it.`,
		);
}

/** The names these records are known by already. They stay with the device when it moves. */
function namesOf(
	{ inventory: { hosts = [], services = [] } }: KnowledgeArchive,
	refs: ReadonlySet<string>,
	to: string,
): Map<string, string> {
	const rows = [
		...hosts.filter(({ id }) => refs.has(`host:${id}`)),
		...services.filter(({ id }) => refs.has(`service:${id}`)),
	];
	return new Map(
		rows
			.flatMap((row) => [
				"domain" in row ? row.domain : undefined,
				row.url && new URL(row.url).hostname,
				row.probe?.url && new URL(row.probe.url).hostname,
				row.probe?.host,
			])
			.flatMap((name) =>
				name && !isIP(name)
					? [[name.toLowerCase().replace(/\.$/, ""), to] as const]
					: [],
			),
	);
}

/** Whoever answers at an address a device left is a device of its own, and seen for the first time. */
function welcomeStranger(pass: Pass, ip: string): void {
	const at = pass.now.toISOString();
	saveSightings([
		{
			ip,
			firstSeen: at,
			lastSeen: at,
			looks: 1,
			answers: 1,
			misses: 0,
			missedSince: null,
			streak: 1,
			upSince: at,
			names: [],
			ports: {},
		},
	]);
}

/** Notes that still name an address a device left: Ancharr's own are corrected, others are asked about. */
async function correctNotes(pass: Pass, from: string, to: string) {
	const spec = { type: "notes" as const, from, to };
	const change = buildChange(spec, await exportKnowledgeBase());
	if (!change) return;
	const owned = ownedRecords();
	const mine = change.patch.facts.filter(({ slug }) =>
		owned.has(`fact:${slug}`),
	);
	const key = `notes:${from}:${to}`;
	if (mine.length)
		await publish(pass, {
			key,
			text: `Corrected ${from} to ${to} in ${mine.length === 1 ? "a note" : `${mine.length} notes`} Ancharr wrote.`,
			changes: { facts: bareFacts(mine) },
		});
	if (mine.length < change.patch.facts.length)
		await askOwner(
			pass,
			key,
			spec,
			`Correct ${from} to ${to} in your notes?`,
			"The device moved. These notes were written or confirmed by a person.",
		);
}

/** The new answer is the known one from now on, so it is reported once. */
function accept(ip: string, port: number, what: "nextKey" | "nextService") {
	const row = readSightings().get(ip);
	const sight = row?.ports[port];
	if (!row || !sight) return;
	const { nextKey, nextService, ...rest } = sight;
	saveSightings([
		{
			...row,
			ports: {
				...row.ports,
				[port]:
					what === "nextKey"
						? {
								...rest,
								...(nextService && { nextService }),
								// The next look tells whether this one identifies the device.
								...(nextKey && {
									tlsKey: nextKey.value,
									shared: true,
									keySince: nextKey.since,
									copied: undefined,
								}),
							}
						: {
								...rest,
								...(nextKey && { nextKey }),
								...nextService?.value,
							},
			},
		},
	]);
}

/** Whether other addresses were looked at after this, or nobody is likely to do it any more. */
function searchedSince(pass: Pass, since: string): boolean {
	return (
		searchSince(since) === "done" ||
		pass.now.getTime() - Date.parse(since) > thresholds.nextScanMs
	);
}

async function handle(
	pass: Pass,
	d: Drift,
	archive: KnowledgeArchive,
	owned: ReadonlySet<string>,
): Promise<void> {
	const sightings = readSightings();
	const { hosts = [], services = [] } = spoken(archive).inventory;
	const saw = (ip: string) =>
		pass.results.some((r) => r.observations.some((o) => o.ip === ip));
	switch (d.kind) {
		case "new-device": {
			const row = sightings.get(d.ip);
			if (row && saw(d.ip)) await recordDevice(pass, d.key, row, archive);
			return;
		}
		case "new-service": {
			const sight = sightings.get(d.ip)?.ports[d.port];
			const host = hosts.find(({ id }) => id === d.hostId);
			if (!sight || !host || !saw(d.ip)) return;
			const service = serviceRecord(archive, d.ip, d.port, sight, host.id);
			await publish(pass, {
				key: d.key,
				text: `${service.name} now runs on ${host.name}, port ${d.port}. Recorded.`,
				changes: { services: [service] },
				seenAt: { [`service:${service.id}`]: d.ip },
			});
			return;
		}
		case "moved":
			if (!saw(d.to)) return;
			await recordMove(pass, d, archive, owned);
			return;
		case "changed-key": {
			// First find out whether the known key is somewhere else now: then this is a move.
			if (!searchedSince(pass, d.since)) return;
			const name =
				services.find(({ id }) => id === d.serviceId)?.name ?? "A service";
			addEvent({
				runId: pass.runId,
				at: pass.now,
				level: "changed",
				driftKey: d.key,
				step: null,
				text: `${placed(name, `${d.ip}:${d.port}`)} shows a new certificate key.`,
				reported: [],
			});
			accept(d.ip, d.port, "nextKey");
			return;
		}
		case "changed-service": {
			const service = services.find(({ id }) => id === d.serviceId);
			if (!service || !saw(d.ip) || !searchedSince(pass, d.since)) return;
			const spec = {
				type: "service" as const,
				serviceId: d.serviceId,
				name: serviceLabel(d.next),
				category: categories[d.next.service ?? ""] ?? "Other",
				scheme: d.next.scheme,
			};
			const change = buildChange(spec, archive);
			// The record says so already, for instance because the owner changed it first.
			if (!change) return accept(d.ip, d.port, "nextService");
			const ref = `service:${d.serviceId}`;
			const written = owned.has(ref)
				? await publish(pass, {
						key: d.key,
						text: `Port ${d.port} on ${d.ip} now runs ${spec.name}${service.name.includes(d.ip) ? "" : ` instead of ${service.name}`}. Its record now says so.`,
						changes: { services: change.patch.inventory.services },
						seenAt: { [ref]: d.ip },
					})
				: "held";
			if (written === "published") accept(d.ip, d.port, "nextService");
			if (written === "held")
				await askOwner(
					pass,
					d.key,
					spec,
					`Is ${service.name} now ${spec.name}?`,
					`Port ${d.port} on ${d.ip} identifies itself as ${spec.name}. A person confirmed this record, so Ancharr did not change it.`,
				);
			return;
		}
		case "absent":
		case "returned": {
			const host = hosts.find(({ id }) => id === d.hostId);
			if (!host) return;
			const gone = d.kind === "absent";
			await askOwner(
				pass,
				d.key,
				{
					type: "status",
					hostId: host.id,
					status: gone ? "offline" : "online",
				},
				gone
					? `Is ${host.name} gone for good?`
					: `Is ${host.name} back in use?`,
				gone
					? `It has not answered since ${d.since.slice(0, 10)}. Marking it offline keeps its record and stops the reports.`
					: `It is recorded as offline but answers at ${d.ip}.`,
			);
			return;
		}
		case "unclear":
		case "silent":
		case "service-down":
		case "app-down":
			return;
	}
}

/** How a recorded device looked, and the MAC address that was at its address then. */
type KnownLooks = Record<
	string,
	Omit<RemovedDevice, "removedAt"> & { mac?: string }
>;

/** Which MAC address belongs to which record, the owner's word first, and where each one is now. */
export function currentMacs(
	{ inventory }: KnowledgeArchive,
	now: Macs["now"],
): Macs {
	const known = readState<KnownLooks>("known", {});
	const own = (inventory.hosts ?? []).flatMap(({ id, ip, mac: written }) => {
		const mac = written
			? macAddress(written)
			: known[id]?.ip === ip
				? known[id].mac
				: undefined;
		return mac && !isRandomMac(mac) ? [[id, mac] as const] : [];
	});
	return {
		// One that two records share names neither of them.
		recorded: new Map(
			own.filter(([, mac]) => own.filter(([, m]) => m === mac).length === 1),
		),
		now,
	};
}

/** Every difference between the records and what was seen, as of now. */
export async function currentDrift(
	now: Date,
	allows: Approval["allows"],
	macsNow: Macs["now"] = macsByAddress(knownDevices(now)),
): Promise<Drift[]> {
	const archive = await exportKnowledgeBase();
	return compare({
		archive,
		sightings: readSightings(),
		apps: readApps(),
		allows,
		declined: isDeclined,
		watch: readWatch(),
		connected: connectedHosts(archive, listPublicProviders()),
		macs: currentMacs(archive, macsNow),
		removed: readRemoved(),
		now,
	});
}

/**
 * Remember how each recorded device looks, so one the owner removes is known again. A device that
 * is recorded again, for instance because a removal was undone, is no longer a removed one.
 */
async function noteRemovals(pass: Pass): Promise<void> {
	const { hosts = [] } = spoken(await exportKnowledgeBase()).inventory;
	const sightings = readSightings();
	const before = readState<KnownLooks>("known", {});
	const recorded = new Set(hosts.map(({ id }) => id));
	const addresses = new Set(hosts.flatMap(addressesOf));
	for (const { mac: _mac, ...gone } of Object.values(before)) {
		// Another record has its address: a duplicate went, not the device.
		if (recorded.has(gone.hostId) || addresses.has(gone.ip)) continue;
		saveRemoved({ ...gone, removedAt: pass.now.toISOString() });
		// It is looked at like any stranger from now on, or its silence would never be noticed.
		const row = sightings.get(gone.ip);
		if (row?.baseline) {
			const { baseline: _baseline, ...rest } = row;
			saveSightings([rest]);
		}
	}
	const since = (at: string) => pass.now.getTime() - Date.parse(at);
	for (const { hostId, ip, keys, services, removedAt } of readRemoved()) {
		const row = sightings.get(ip);
		const over =
			!row ||
			(row.missedSince !== null &&
				since(row.missedSince) >= thresholds.removedSilentMs) ||
			since(removedAt) >= thresholds.removedForMs;
		if (recorded.has(hostId)) forgetRemoved(hostId);
		else if (!keys.length && !services.length && over) {
			forgetRemoved(hostId);
			// Whatever answers there next is seen for the first time.
			forgetSightings([ip]);
		}
	}
	const macsNow = macsOf(pass);
	/** The MAC address of what answers here, when it names one device. */
	const macOf = (row: Sighting | undefined): string | undefined => {
		const here = row?.misses === 0 ? macsNow.get(row.ip) : undefined;
		return row &&
			here &&
			!isRandomMac(here.mac) &&
			!isSharedMac(here, [row.ip], sightings)
			? here.mac
			: undefined;
	};
	writeState(
		"known",
		Object.fromEntries(
			hosts.map(({ id, name, ip }) => {
				const row = sightings.get(ip);
				const seen = row && traitsOf(row, pass.now);
				const old = before[id]?.ip === ip ? before[id] : undefined;
				// The first one stays: whatever answers there later can be another device.
				const mac = old?.mac ?? macOf(row);
				return [
					id,
					{
						hostId: id,
						name: sentence(name),
						ip,
						// While it is silent, what it last showed still counts.
						keys: seen?.keys.length ? seen.keys : (old?.keys ?? []),
						services: seen?.services.length
							? seen.services
							: (old?.services ?? []),
						ports: Object.keys(row?.ports ?? {}).map(Number),
						...(mac && { mac }),
					} satisfies KnownLooks[string],
				];
			}),
		),
	);
}

const driftNow = (pass: Pass) =>
	currentDrift(pass.now, pass.allowed?.allows ?? (() => false), macsOf(pass));

/** Compare, write what is Ancharr's to write, ask about the rest, and return what is still different. */
export async function reconcile(pass: Pass): Promise<Drift[]> {
	// Beside a setup run only the watch goes on. Records and questions wait until it is done.
	if (pass.light || setupWrites()) return driftNow(pass);
	await noteRemovals(pass);
	// Moves first, so a device's old address is settled before anything is recorded as new.
	const order = (d: Drift) => Number(d.kind !== "moved");
	const found = (await driftNow(pass)).sort((a, b) => order(a) - order(b));
	const today = eventsSince(new Date(pass.now.getTime() - 24 * 60 * 60_000));
	let room = Math.min(
		thresholds.newPerPass,
		thresholds.newPerDay -
			today.filter((e) => e.level === "did" && e.driftKey.startsWith("new:"))
				.length,
	);
	// One at least, so that it comes to an end however slow the store is.
	let some = false;
	for (const d of found) {
		pass.proceed();
		if (setupWrites()) break;
		if (some && pass.isDue()) {
			pass.cutShort = true;
			break;
		}
		// One device can answer at many addresses. The rest is counted, not recorded.
		if (d.kind === "new-device" && room-- <= 0) {
			pass.crowded = true;
			continue;
		}
		// Records as the write before this one left them.
		const archive = await exportKnowledgeBase();
		await step(() => handle(pass, d, archive, ownedRecords()));
		some = true;
	}
	const after = await exportKnowledgeBase();
	// Only once the record says so: a move the owner declined corrects nothing. Kept until it is done,
	// because the difference itself is gone by the next pass.
	type Move = { from: string; to: string };
	let moves = [
		...readState<Move[]>("moves", []),
		...found.flatMap((d) =>
			d.kind === "moved" &&
			d.sure &&
			after.inventory.hosts?.some(
				({ id, ip }) => id === d.hostId && ip === d.to,
			)
				? [{ from: d.from, to: d.to }]
				: [],
		),
	];
	writeState("moves", moves);
	for (const { from, to } of moves) {
		if (pass.isDue()) {
			pass.cutShort = true;
			break;
		}
		await step(() => correctNotes(pass, from, to));
		moves = moves.slice(1);
		writeState("moves", moves);
	}
	// What this pass recorded can be removed before the next one starts.
	await noteRemovals(pass);
	const left = await driftNow(pass);
	await refreshQuestions(pass, new Set(left.map(({ key }) => key)));
	return left;
}
