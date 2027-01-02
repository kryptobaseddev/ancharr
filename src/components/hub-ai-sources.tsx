import {
	checkupHash,
	connectionHash,
	deviceDetailHash,
} from "./hub-navigation";
import { Button } from "./ui/button";

export interface AnswerSource {
	key: string;
	label: string;
	href: string;
	checkedAt?: string;
	/** Volumes or drives are part of this result, so its page shows the storage used. */
	storage?: true;
}

type SourceMessage = {
	role: string;
	parts: {
		type: string;
		name?: string;
		id?: string;
		toolCallId?: string;
		content?: unknown;
		state?: string;
	}[];
};

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
	typeof value === "string" && value.trim() ? value.trim() : "";

function timestamp(row: Record<string, unknown>): string | undefined {
	for (const key of [
		"exportedAt",
		"checkedAt",
		"updatedAt",
		"updated",
		"lastSeen",
		"lastRun",
		"createdAt",
	]) {
		const value = text(row[key]);
		if (value) return value;
	}
	return undefined;
}

function label(row: Record<string, unknown>, fallback: string): string {
	return (
		text(row.name) ||
		text(row.providerName) ||
		text(row.title) ||
		text(row.summary) ||
		text(row.domain) ||
		text(row.id) ||
		fallback
	).slice(0, 180);
}

function readingSources(value: unknown): AnswerSource[] {
	const found: AnswerSource[] = [];
	const visit = (
		entry: unknown,
		inheritedProvider = "",
		inheritedAt?: string,
	) => {
		if (Array.isArray(entry)) {
			for (const item of entry) visit(item, inheritedProvider, inheritedAt);
			return;
		}
		const row = record(entry);
		if (!Object.keys(row).length) return;
		const providerId = text(row.providerId) || inheritedProvider;
		const at = timestamp(row) ?? inheritedAt;
		const identified =
			text(row.itemId) ||
			text(row.id) ||
			text(row.name) ||
			text(row.providerName) ||
			text(row.summary) ||
			text(row.title);
		if (providerId && identified) {
			found.push({
				key: `reading:${providerId}:${text(row.itemId) || text(row.id) || label(row, "reading")}`,
				label: label(row, "Connection reading"),
				href: `#${connectionHash(providerId)}`,
				...(at && { checkedAt: at }),
				...(row.kind === "drive" && { storage: true as const }),
			});
		}
		for (const item of Object.values(row)) visit(item, providerId, at);
	};
	visit(value);
	return found;
}

function inventorySources(output: unknown): AnswerSource[] {
	const body = record(output);
	const rows = (key: string) =>
		Array.isArray(output) ? list(output) : list(body[key]);
	const hosts = rows("hosts")
		.map(record)
		.flatMap((row) => {
			const id = text(row.id);
			if (!id) return [];
			const at = timestamp(row);
			const storage = [row.volumes, row.drives].some(
				(value) => Array.isArray(value) && value.length > 0,
			);
			return [
				{
					key: `host:${id}`,
					label: label(row, id),
					href: `#${deviceDetailHash(id)}`,
					...(at && { checkedAt: at }),
					...(storage && { storage: true as const }),
				},
			];
		});
	const services = rows("services")
		.map(record)
		.flatMap((row) => {
			const id = text(row.id) || text(row.serviceId);
			if (!id) return [];
			const at = timestamp(row);
			return [
				{
					key: `service:${id}:${text(row.domain)}`,
					label: label(row, id),
					href: "#services",
					...(at && { checkedAt: at }),
				},
			];
		});
	const facts = rows("facts")
		.map(record)
		.flatMap((row) => {
			const slug = text(row.slug);
			if (!slug) return [];
			const at = timestamp(row);
			return [
				{
					key: `fact:${slug}`,
					label: label(row, slug),
					href: "#knowledge",
					...(at && { checkedAt: at }),
				},
			];
		});
	return [...hosts, ...services, ...facts];
}

function findingSources(output: unknown): AnswerSource[] {
	const body = record(output);
	return [...list(body.links), ...list(body.notes)]
		.map(record)
		.flatMap((row) => {
			const id = text(row.id) || text(row.slug);
			if (!id) return [];
			const type = text(row.type);
			const at = timestamp(row);
			return [
				{
					key: `${type || "note"}:${id}`,
					label: label(row, id),
					href:
						type === "host"
							? `#${deviceDetailHash(id)}`
							: type === "service"
								? "#services"
								: type
									? "#routines"
									: "#knowledge",
					...(at && { checkedAt: at }),
				},
			];
		});
}

function routineSources(name: string, output: unknown): AnswerSource[] {
	if (!["hub_briefing", "findings_list", "routines_list"].includes(name))
		return [];
	const body = record(output);
	const rows = Array.isArray(output)
		? list(output)
		: [...list(body.findings), ...list(body.routines), ...list(body.checks)];
	return rows.map(record).flatMap((row) => {
		const id = text(row.fingerprint) || text(row.id) || label(row, "routine");
		const at = timestamp(row);
		return [
			{
				key: `routine:${id}`,
				label: label(row, id),
				href: "#routines",
				...(at && { checkedAt: at }),
			},
		];
	});
}

/** Dated checkups the answer read. Each link opens that checkup again. */
function checkupSources(name: string, output: unknown): AnswerSource[] {
	if (name !== "checkups_list" && name !== "checkup_read") return [];
	const rows =
		name === "checkups_list"
			? Array.isArray(output)
				? output
				: list(record(output).checkups)
			: [output];
	return rows.map(record).flatMap((row) => {
		const id = text(row.id);
		if (!id) return [];
		const at = text(row.startedAt);
		return [
			{
				key: `checkup:${id}`,
				label: `Checkup: ${text(row.headline) || text(row.status)}`,
				href: `#${checkupHash(id)}`,
				...(at && { checkedAt: at }),
			},
		];
	});
}

function toolSources(name: string, output: unknown): AnswerSource[] {
	const inventory = [
		"kb_search",
		"kb_list_hosts",
		"kb_list_services",
		"kb_list_facts",
		"arr_list_services",
		"dns_list_records",
		"proxy_list_routes",
	].includes(name)
		? inventorySources(output)
		: [];
	const findings = name === "finding_evidence" ? findingSources(output) : [];
	const context =
		name === "kb_get_context_pack"
			? [
					{
						key: "knowledge-context",
						label: "Knowledge base context pack",
						href: "#knowledge",
					},
				]
			: [];
	return [
		...inventory,
		...findings,
		...context,
		...routineSources(name, output),
		...checkupSources(name, output),
		...readingSources(output),
	];
}

function successfulOutput(part: SourceMessage["parts"][number]): unknown {
	if (part.type !== "tool-result" || part.state === "error") return undefined;
	if (typeof part.content !== "string") return undefined;
	try {
		return JSON.parse(part.content) as unknown;
	} catch {
		return undefined;
	}
}

/** Sources from successful structured tool results since this answer's user question, never answer text. */
export function answerSources(
	messages: readonly SourceMessage[],
	answerIndex: number,
): AnswerSource[] {
	let since = 0;
	for (let index = answerIndex - 1; index >= 0; index -= 1) {
		if (messages[index].role === "user") {
			since = index + 1;
			break;
		}
	}
	const names = new Map<string, string>();
	for (const message of messages.slice(since, answerIndex + 1))
		for (const part of message.parts) {
			const id = part.toolCallId ?? part.id;
			if (part.type === "tool-call" && id && part.name)
				names.set(id, part.name);
		}
	const unique = new Map<string, AnswerSource>();
	for (const message of messages.slice(since, answerIndex + 1))
		for (const part of message.parts) {
			const name = part.name ?? (part.toolCallId && names.get(part.toolCallId));
			if (!name) continue;
			const output = successfulOutput(part);
			if (output === undefined) continue;
			for (const source of toolSources(name, output))
				unique.set(`${source.key}|${source.checkedAt ?? ""}`, source);
		}
	return [...unique.values()];
}

export function sourceAge(checkedAt: string | undefined, now = Date.now()) {
	if (!checkedAt) return "age not reported";
	const time = Date.parse(checkedAt);
	if (!Number.isFinite(time)) return "age not reported";
	const minutes = Math.max(0, Math.floor((now - time) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m old`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h old`;
	return `${Math.floor(hours / 24)}d old`;
}

/** Only when the answer read volumes or drives; with several places it leads to all devices. */
export function AnswerStorageLink({ sources }: { sources: AnswerSource[] }) {
	const places = new Set(
		sources.flatMap(({ storage, href }) => (storage ? [href] : [])),
	);
	if (!places.size) return null;
	const [place] = places;
	return (
		<Button asChild variant="outline" className="min-h-11">
			<a href={places.size === 1 ? place : "#devices"}>View storage</a>
		</Button>
	);
}

export function AnswerSources({
	sources,
	now,
}: {
	sources: AnswerSource[];
	now?: number;
}) {
	if (!sources.length) return null;
	return (
		<details className="border-t pt-2 text-sm" data-answer-sources>
			<summary className="min-h-11 cursor-pointer">
				Sources · {sources.length}
			</summary>
			<ul className="space-y-2 pt-1">
				{sources.map((source) => (
					<li key={`${source.key}|${source.checkedAt ?? ""}`}>
						<a className="hub-link break-words" href={source.href}>
							{source.label}
						</a>
						<span className="text-muted-foreground">
							{" · "}
							{sourceAge(source.checkedAt, now)}
						</span>
					</li>
				))}
			</ul>
		</details>
	);
}
