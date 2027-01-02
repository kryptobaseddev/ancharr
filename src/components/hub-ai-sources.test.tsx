import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
	AnswerSources,
	AnswerStorageLink,
	answerSources,
	sourceAge,
} from "./hub-ai-sources";

const now = Date.parse("2030-01-02T12:00:00Z");
const checkedAt = "2030-01-02T10:30:00Z";
const textMessage = (text: string) => ({
	role: "assistant",
	parts: [{ type: "text", content: text }],
});

it("lists the actual provider and item readings used, with age and links", () => {
	const messages = [
		{ role: "user", parts: [{ type: "text", content: "How is Docker?" }] },
		{
			role: "assistant",
			parts: [
				{
					type: "tool-result",
					toolCallId: "call-1",
					name: "connections_readings",
					state: "output-available",
					content: JSON.stringify([
						{
							providerId: "docker/main",
							name: "Media Docker",
							checkedAt,
							items: [
								{ id: "container:abc", name: "bazarr", status: "running" },
							],
						},
					]),
				},
				{ type: "text", content: "Invented Source: not-a-real-record" },
			],
		},
	];
	const sources = answerSources(messages, 1);
	expect(sources).toEqual([
		{
			key: "reading:docker/main:Media Docker",
			label: "Media Docker",
			href: "#connections/docker%2Fmain",
			checkedAt,
		},
		{
			key: "reading:docker/main:container:abc",
			label: "bazarr",
			href: "#connections/docker%2Fmain",
			checkedAt,
		},
	]);
	expect(sourceAge(checkedAt, now)).toBe("1h old");
	expect(JSON.stringify(sources)).not.toContain("not-a-real-record");
	const html = renderToStaticMarkup(
		<AnswerSources sources={sources} now={now} />,
	);
	expect(html).toContain("Sources · 2");
	expect(html).toContain("1h old");
	expect(html).toContain('href="#connections/docker%2Fmain"');
});

it("uses tool-call names when results omit them and reports undated record age", () => {
	const messages = [
		{ role: "user", parts: [{ type: "text", content: "What is recorded?" }] },
		{
			role: "assistant",
			parts: [
				{
					type: "tool-call",
					id: "call-kb",
					name: "kb_search",
					state: "output-available",
				},
				{
					type: "tool-result",
					toolCallId: "call-kb",
					state: "output-available",
					content: JSON.stringify({
						hosts: [{ id: "nas 1", name: "Main NAS" }],
						services: [],
						facts: [{ slug: "backup-note", title: "Backup note" }],
					}),
				},
				{ type: "text", content: "The records are listed." },
			],
		},
	];
	expect(answerSources(messages, 1)).toEqual([
		{
			key: "host:nas 1",
			label: "Main NAS",
			href: "#devices/nas%201",
		},
		{
			key: "fact:backup-note",
			label: "Backup note",
			href: "#knowledge",
		},
	]);
	expect(sourceAge(undefined, now)).toBe("age not reported");
});

it("shows View storage only for answers whose tool results include storage", () => {
	const messages = [
		{ role: "user", parts: [{ type: "text", content: "How much space?" }] },
		{
			role: "assistant",
			parts: [
				{
					type: "tool-result",
					toolCallId: "call-storage",
					name: "kb_list_hosts",
					state: "output-available",
					content: JSON.stringify([
						{
							id: "nas 1",
							name: "Synthetic NAS",
							volumes: [{ name: "Volume 1", capacity: "8 TB" }],
							drives: [],
						},
					]),
				},
				{ type: "text", content: "Storage answer" },
			],
		},
	];
	const sources = answerSources(messages, 1);
	expect(sources[0]).toMatchObject({ storage: true });
	const html = renderToStaticMarkup(<AnswerStorageLink sources={sources} />);
	expect(html).toContain("View storage");
	expect(html).toContain('href="#devices/nas%201"');
	expect(html).toContain("min-h-11");
	const withoutStorage = answerSources(
		[
			messages[0],
			{
				...messages[1],
				parts: [
					{
						...messages[1].parts[0],
						content: JSON.stringify([{ id: "nas 1", name: "Synthetic NAS" }]),
					},
					messages[1].parts[1],
				],
			},
		],
		1,
	);
	expect(withoutStorage[0]?.storage).toBeUndefined();
	expect(
		renderToStaticMarkup(<AnswerStorageLink sources={withoutStorage} />),
	).toBe("");
});

it("shows View storage for live drive readings, and all devices when there are several", () => {
	const answer = (...providers: string[]) =>
		renderToStaticMarkup(
			<AnswerStorageLink
				sources={answerSources(
					[
						{ role: "user", parts: [{ type: "text", content: "Space?" }] },
						{
							role: "assistant",
							parts: [
								{
									type: "tool-result",
									toolCallId: "call-readings",
									name: "connections_readings",
									state: "output-available",
									content: JSON.stringify(
										providers.map((providerId) => ({
											providerId,
											name: providerId,
											checkedAt,
											items: [
												{ id: "v1", name: "Volume 1", kind: "drive" },
												{ id: "v2", name: "Volume 2", kind: "drive" },
											],
										})),
									),
								},
							],
						},
					],
					1,
				)}
			/>,
		);
	expect(answer("nas")).toContain('href="#connections/nas"');
	expect(answer("nas", "cabin")).toContain('href="#devices"');
});

it("does not leak sources or failed results into another answer", () => {
	const messages = [
		{ role: "user", parts: [{ type: "text", content: "First" }] },
		{
			role: "assistant",
			parts: [
				{
					type: "tool-result",
					toolCallId: "call-1",
					name: "kb_list_readings",
					state: "output-available",
					content: JSON.stringify([
						{
							providerId: "plex",
							itemId: "library:movies",
							summary: "Plex · Movies",
							checkedAt,
						},
					]),
				},
				{ type: "text", content: "First answer" },
			],
		},
		{ role: "user", parts: [{ type: "text", content: "Second" }] },
		{
			role: "assistant",
			parts: [
				{
					type: "tool-result",
					toolCallId: "call-2",
					name: "kb_list_readings",
					state: "error",
					content: JSON.stringify([{ providerId: "secret", name: "Hidden" }]),
				},
				{ type: "text", content: "Second answer" },
			],
		},
		textMessage("Third answer"),
	];
	expect(answerSources(messages, 1)).toEqual([
		{
			key: "reading:plex:library:movies",
			label: "Plex · Movies",
			href: "#connections/plex",
			checkedAt,
		},
	]);
	expect(answerSources(messages, 3)).toEqual([]);
	expect(answerSources(messages, 4)).toEqual([]);
});

it("links a checkup the answer read to that dated checkup and its sources", () => {
	const sources = answerSources(
		[
			{ role: "user", parts: [] },
			{
				role: "assistant",
				parts: [
					{
						type: "tool-result",
						name: "checkup_read",
						content: JSON.stringify({
							id: "c1",
							startedAt: checkedAt,
							headline: "1 warning",
							coverage: [
								{ name: "NAS", state: "current", providerId: "nas", checkedAt },
							],
							findings: [],
						}),
					},
				],
			},
		],
		1,
	);
	expect(sources).toEqual([
		{
			key: "checkup:c1",
			label: "Checkup: 1 warning",
			href: "#review/c1",
			checkedAt,
		},
		{
			key: "reading:nas:NAS",
			label: "NAS",
			href: "#connections/nas",
			checkedAt,
		},
	]);
});

it("links checkups from both paged and legacy list responses", () => {
	const row = {
		id: "c2",
		startedAt: checkedAt,
		headline: "2 warnings",
	};
	for (const output of [
		[row],
		{ checkups: [row], nextCursor: "older-history" },
	])
		expect(
			answerSources(
				[
					{ role: "user", parts: [] },
					{
						role: "assistant",
						parts: [
							{
								type: "tool-result",
								name: "checkups_list",
								content: JSON.stringify(output),
							},
						],
					},
				],
				1,
			),
		).toEqual([
			{
				key: "checkup:c2",
				label: "Checkup: 2 warnings",
				href: "#review/c2",
				checkedAt,
			},
		]);
});
