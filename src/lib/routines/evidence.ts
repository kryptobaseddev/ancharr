import { connectionHealth } from "#/components/connection-health";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { present } from "#/lib/kb/unconfirmed";
import { type Finding, stuck } from "./catalog";

/**
 * What a finding rests on, for Hub AI, MCP and the Briefing alike: the saved readings it
 * came from, how fresh they are, inventory it links to and what stays unknown. Built from
 * saved readings and the inventory only, so reading it never contacts a device or provider.
 */
export interface FindingEvidence {
	finding: Pick<Finding, "fingerprint" | "routine" | "severity" | "title"> & {
		status: string;
		firstSeen: string;
		lastSeen: string;
	};
	sources: {
		providerId: string;
		name: string;
		driver: string;
		freshness: string;
		checkedAt?: string;
		lastOkAt?: string;
	}[];
	observed?: Pick<
		ReadingItem,
		"kind" | "name" | "status" | "progress" | "detail"
	>;
	links: {
		type: "service" | "host" | "transfer" | "request";
		id: string;
		name: string;
		certainty: "exact" | "possible";
		reason: string;
	}[];
	/** Knowledge notes already recorded for this finding. */
	notes: { slug: string; title: string }[];
	unknowns: string[];
	/** A reviewable note an agent with proposal scope may submit for owner approval. */
	proposal?: { action: "kb_record_fact"; input: Record<string, unknown> };
}

export interface FindingRecord extends Finding {
	status: string;
	firstSeen: string;
	lastSeen: string;
}

const maxLinks = 10;
const maxUnknowns = 6;
/** Findings that rest on the inventory, the journal or Ancharr itself, not on a connection's reading. */
export const localSource =
	/^(?:(?:Knowledge base|Action journal|Network look)\b|Ancharr$)/;

function endpoint(url?: string): { address: string; path: string } | undefined {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
		return {
			address: `${parsed.hostname.toLowerCase()}:${port}`,
			path: parsed.pathname.replace(/\/+$/, "") || "/",
		};
	} catch {
		return undefined;
	}
}

const sameTitle = (value: string) =>
	value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();

/** Connections a routine named in the source line; several are joined with "; ". */
function sourcesOf(finding: Finding, providers: Provider[]) {
	const matched: Provider[] = [];
	let missing = 0;
	let ambiguous = 0;
	if (localSource.test(finding.source)) return { matched, missing, ambiguous };
	for (const part of finding.source.split("; ")) {
		const hits = providers.filter(
			(provider) =>
				part === provider.name || part.startsWith(`${provider.name} check at `),
		);
		if (hits.length === 0) missing += 1;
		if (hits.length > 1) ambiguous += 1;
		for (const hit of hits) if (!matched.includes(hit)) matched.push(hit);
	}
	return { matched, missing, ambiguous };
}

export function buildFindingEvidence(
	finding: FindingRecord,
	providers: Provider[],
	archive: KnowledgeArchive,
	now = Date.now(),
): FindingEvidence {
	const unknowns: string[] = [];
	const links: FindingEvidence["links"] = [];
	const { matched, missing, ambiguous } = sourcesOf(finding, providers);
	if (missing === 1)
		unknowns.push("A connection that reported this is no longer saved.");
	if (missing > 1)
		unknowns.push(
			`${missing} connections that reported this are no longer saved.`,
		);
	if (ambiguous > 0)
		unknowns.push(
			"Several connections share a name, so the source is ambiguous.",
		);
	const sources = matched.map((provider) => {
		const health = connectionHealth(provider, now);
		if (health.state !== "ok")
			unknowns.push(`${provider.name}: ${health.label.toLowerCase()}.`);
		return {
			providerId: provider.id,
			name: provider.name,
			driver: provider.driver,
			freshness: health.label,
			checkedAt: health.checkedAt,
			lastOkAt: health.lastOkAt,
		};
	});

	const source =
		matched.length === 1 && ambiguous === 0 ? matched[0] : undefined;
	const item =
		finding.subject.type === "item" && source?.reading?.ok
			? source.reading.items.find((entry) => entry.id === finding.subject.id)
			: undefined;
	if (finding.subject.type === "item" && source && !item)
		unknowns.push(
			"Not in the latest reading: it may have finished, been removed or the check failed.",
		);

	const services = archive.inventory.services ?? [];
	const hosts = archive.inventory.hosts ?? [];
	const client = source ? endpoint(source.baseUrl) : undefined;
	const clientServices: {
		service: (typeof services)[number];
		exact: boolean;
	}[] = [];
	for (const service of client ? services : []) {
		const recorded = endpoint(service.url);
		if (
			recorded?.address !== client?.address &&
			`${service.ip}:${service.port}` !== client?.address
		)
			continue;
		clientServices.push({ service, exact: recorded?.path === client?.path });
	}
	for (const { service, exact } of clientServices) {
		links.push({
			type: "service",
			id: service.id,
			name: service.name,
			certainty: exact ? "exact" : "possible",
			reason: exact
				? `Recorded at the connection's address (${client?.address})`
				: `Same address (${client?.address}), different path`,
		});
		const host = exact && hosts.find((entry) => entry.id === service.host);
		if (host)
			links.push({
				type: "host",
				id: host.id,
				name: host.name,
				certainty: "exact",
				reason: `Recorded host of ${service.name}`,
			});
	}
	if (source && clientServices.length === 0)
		unknowns.push(`No recorded service matches ${source.name}'s address.`);

	if (item && (item.kind === "transfer" || item.kind === "request")) {
		const other = item.kind === "transfer" ? "request" : "transfer";
		const title = sameTitle(item.name);
		for (const provider of title ? providers : []) {
			if (provider === source || !provider.reading?.ok) continue;
			const health = connectionHealth(provider, now);
			const freshness =
				health.state === "ok" ? "" : `, ${health.label.toLowerCase()}`;
			for (const entry of provider.reading.items) {
				if (entry.kind !== other || sameTitle(entry.name) !== title) continue;
				links.push({
					type: other,
					id: entry.id,
					name: `${entry.name} in ${provider.name}`,
					certainty: "possible",
					reason: `Same title only (${entry.status}${freshness})`,
				});
			}
		}
		if (!links.some((link) => link.type === other))
			unknowns.push(`No matching ${other} was found in other saved readings.`);
	}

	const tag = `finding:${finding.fingerprint}`;
	const notes = archive.facts
		.filter((fact) => fact.tags?.includes(tag))
		.map((fact) => ({ slug: fact.slug, title: present(fact).title }));
	const exact = clientServices.filter((entry) => entry.exact);
	const exactService = exact.length === 1 ? exact[0].service : undefined;
	const shownLinks = links.slice(0, maxLinks);
	const shownUnknowns = unknowns.slice(0, maxUnknowns);
	// Only a transfer that is still reported stuck, on an open finding, gets a note to propose.
	const stalled =
		finding.routine === "stalled-downloads" &&
		finding.status === "open" &&
		item !== undefined &&
		stuck.test(item.status) &&
		item.progress !== 100;

	return {
		finding: {
			fingerprint: finding.fingerprint,
			routine: finding.routine,
			severity: finding.severity,
			title: finding.title,
			status: finding.status,
			firstSeen: finding.firstSeen,
			lastSeen: finding.lastSeen,
		},
		sources,
		...(item && {
			observed: {
				kind: item.kind,
				name: item.name,
				status: item.status,
				progress: item.progress,
				detail: item.detail,
			},
		}),
		links: shownLinks,
		notes,
		unknowns: shownUnknowns,
		...(stalled &&
			item &&
			source &&
			notes.length === 0 && {
				proposal: {
					action: "kb_record_fact",
					input: {
						title: `Stalled download: ${item.name}`.slice(0, 200),
						category: "caveat",
						summary: `${item.name} reported ${item.status} in ${source.name}.`,
						content: [
							`${source.name} reported "${item.name}" as ${item.status}${item.progress === undefined ? "" : ` at ${item.progress}%`} (${sources[0]?.freshness ?? "freshness unknown"}, checked ${source.reading?.checkedAt ?? "at an unknown time"}).`,
							...shownLinks.map(
								(link) =>
									`Linked ${link.type}: ${link.name} (${link.certainty}: ${link.reason}).`,
							),
							...shownUnknowns.map((entry) => `Unknown: ${entry}`),
							links.length > shownLinks.length
								? `${links.length - shownLinks.length} more possible links not listed.`
								: "",
							"Recorded from saved readings only; nothing was changed on the download client.",
						]
							.filter(Boolean)
							.join("\n"),
						confidence: "inferred",
						tags: ["stalled-download", tag],
						...(exactService && { serviceId: exactService.id }),
					},
				},
			}),
	};
}
