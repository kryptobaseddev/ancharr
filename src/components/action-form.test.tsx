import { renderToStaticMarkup } from "react-dom/server";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
	type ReactTestRendererNode,
} from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { OwnerForm } from "#/lib/mcp/owner-form";
import { ActionFormCard, PlanValues, turnForms } from "./action-form";
import { type Job, showHidden } from "./action-journal";
import { ProposalCard } from "./hub-ai";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.unstubAllGlobals());

const form: OwnerForm = {
	action: "kb_record_fact",
	question: "What should the note say?",
	fields: [
		{ name: "title", kind: "text", required: true, hint: "Concise title" },
		{
			name: "category",
			kind: "choice",
			required: true,
			options: ["runbook", "decision"],
		},
		{ name: "retentionDays", kind: "number", required: false },
		{ name: "pinned", kind: "toggle", required: false },
		{ name: "host_id", kind: "text", required: false },
	],
	values: { title: "Backup window", category: "runbook" },
};
/** The form the review reproduced the fault with: only an interval was asked for. */
const routine: OwnerForm = {
	action: "routine_configure_propose",
	question: "How often should it run?",
	fields: [
		{ name: "id", kind: "text", required: true },
		{ name: "enabled", kind: "toggle", required: false },
		{ name: "intervalMinutes", kind: "number", required: false },
	],
	values: { id: "connection-health" },
};
const pending: Job = {
	id: "5b0e9d0e-0000-4000-8000-000000000001",
	target: "routine:storage-capacity",
	action: "routine_configure_propose",
	actor: "hub-ai",
	input: { id: "storage-capacity", intervalMinutes: 15 },
	current: { enabled: true, intervalMinutes: 60 },
	planHash: "ab".repeat(32),
	status: "pending",
	createdAt: "2026-12-29T16:00:00.000Z",
	expiresAt: "2026-12-29T16:05:00.000Z",
	canReject: true,
};

const flat = (
	node: ReactTestRendererNode | ReactTestRendererNode[] | null,
): string =>
	node === null
		? ""
		: typeof node === "string"
			? node
			: Array.isArray(node)
				? node.map(flat).join("")
				: flat(node.children);
const text = (tree: ReactTestRenderer) => flat(tree.toJSON());
const field = (tree: ReactTestRenderer, name: string) => {
	const found = tree.root.findAll(
		(node) =>
			typeof node.type === "string" &&
			String(node.props.id ?? "").endsWith(`-f-${name}`),
	)[0];
	if (!found) throw new Error(`no field ${name}`);
	return found;
};
const set = (node: ReactTestInstance, value: string) =>
	act(async () => node.props.onChange({ target: { value } }));
const submit = (tree: ReactTestRenderer) =>
	act(async () =>
		tree.root.findByType("form").props.onSubmit({ preventDefault() {} }),
	);
type Filed = Record<string, string | number | boolean>;
async function mount(
	shown: OwnerForm,
	file: (input: Filed) => Promise<{ job: Job }>,
	disabled = false,
) {
	// Focus moves by element id, which this renderer has no document for.
	vi.stubGlobal("document", { getElementById: () => null });
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(
			<ActionFormCard
				form={shown}
				disabled={disabled}
				file={file}
				review={(id) => <p>Approval card of {id}</p>}
			/>,
		);
	});
	return tree;
}

it("shows the fields of the change as the registry describes them, with what is already known", () => {
	const html = renderToStaticMarkup(
		<ActionFormCard
			form={form}
			file={() => new Promise(() => {})}
			review={() => null}
		/>,
	);
	expect(html).toContain("What should the note say?");
	for (const shown of [
		">Title<",
		'value="Backup window"',
		"Concise title",
		">Category<",
		'<option value="runbook" selected="">runbook</option>',
		"Retention days",
		'inputMode="decimal"',
		"Pinned",
		"Host id",
		"What you leave empty is not part of it.",
	])
		expect(html).toContain(shown);
	// A switch is a choice with a third answer, and starts on it: nobody has said on or off.
	expect(html).not.toContain('type="checkbox"');
	expect(html).toContain(
		'<option value="" selected="">Leave as it is</option>',
	);
	// Optional fields say so; required ones do not.
	expect(html.match(/>optional</g)).toHaveLength(3);
	expect(html).not.toContain("Approve");
});

it("sends nothing the owner left alone: a switch nobody touched is not sent as off", async () => {
	const file = vi.fn(async (_input: Filed) => ({ job: pending }));
	// Asked only for a slower interval, as in the review: the routine must not be turned off.
	let tree = await mount(routine, file);
	await set(field(tree, "intervalMinutes"), "60");
	await submit(tree);
	expect(file).toHaveBeenLastCalledWith({
		id: "connection-health",
		intervalMinutes: 60,
	});
	expect(file.mock.calls[0][0]).not.toHaveProperty("enabled");
	await act(async () => tree.unmount());

	// An explicit answer is sent, either way.
	for (const [chosen, sent] of [
		["false", false],
		["true", true],
	] as const) {
		tree = await mount(routine, file);
		await set(field(tree, "enabled"), chosen);
		await submit(tree);
		expect(file).toHaveBeenLastCalledWith({
			id: "connection-health",
			enabled: sent,
		});
		await act(async () => tree.unmount());
	}
	// What the assistant already knew is shown as chosen, and sent unless the owner clears it.
	const known = { ...routine, values: { ...routine.values, enabled: true } };
	tree = await mount(known, file);
	expect(field(tree, "enabled").props.value).toBe("true");
	await submit(tree);
	expect(file).toHaveBeenLastCalledWith({
		id: "connection-health",
		enabled: true,
	});
	await act(async () => tree.unmount());
	tree = await mount(known, file);
	await set(field(tree, "enabled"), "");
	await submit(tree);
	expect(file).toHaveBeenLastCalledWith({ id: "connection-health" });
	await act(async () => tree.unmount());
});

it("asks for an answer where one is required, a switch included", async () => {
	const file = vi.fn(async (_input: Filed) => ({ job: pending }));
	const strict: OwnerForm = {
		action: "x",
		question: "Sure?",
		fields: [{ name: "acknowledge", kind: "toggle", required: true }],
		values: {},
	};
	const tree = await mount(strict, file);
	await submit(tree);
	expect(file).not.toHaveBeenCalled();
	expect(tree.root.findByProps({ role: "alert" }).props.children).toBe(
		"Choose Acknowledge.",
	);
	expect(field(tree, "acknowledge").props["aria-invalid"]).toBe(true);
	await set(field(tree, "acknowledge"), "false");
	await submit(tree);
	expect(file).toHaveBeenCalledWith({ acknowledge: false });
	await act(async () => tree.unmount());
});

it("files the answers once, typed, and shows the plan's own approval card in the form's place", async () => {
	let finish: (value: { job: Job }) => void = () => {};
	const file = vi.fn(
		(_input: Filed) =>
			new Promise<{ job: Job }>((resolve) => {
				finish = resolve;
			}),
	);
	const tree = await mount(form, file);
	await set(field(tree, "title"), "  Backup window  ");
	await set(field(tree, "retentionDays"), "30");
	await set(field(tree, "pinned"), "true");
	await submit(tree);
	// A second press while the first is on its way sends nothing more.
	await submit(tree);
	expect(file).toHaveBeenCalledTimes(1);
	expect(file).toHaveBeenLastCalledWith({
		title: "Backup window",
		category: "runbook",
		retentionDays: 30,
		pinned: true,
	});
	expect(tree.root.findByProps({ type: "submit" }).props.disabled).toBe(true);
	await act(async () => finish({ job: pending }));
	// The card approves nothing itself: the approval is the usual card's, by the plan's hash.
	expect(tree.root.findAllByType("form")).toHaveLength(0);
	expect(tree.root.findAllByType("button")).toHaveLength(0);
	expect(text(tree)).toContain("Nothing changes until you approve it.");
	expect(text(tree)).toContain(`Approval card of ${pending.id}`);
	await act(async () => tree.unmount());
});

it("keeps a refused or incomplete answer in the form and says what is wrong", async () => {
	const file = vi.fn(async (_input: Filed): Promise<{ job: Job }> => {
		throw Response.json({ error: "Invalid action input" }, { status: 400 });
	});
	const tree = await mount(form, file);
	await set(field(tree, "title"), " ");
	await submit(tree);
	expect(file).not.toHaveBeenCalled();
	expect(tree.root.findByProps({ role: "alert" }).props.children).toBe(
		"Fill in Title.",
	);
	expect(field(tree, "title").props["aria-invalid"]).toBe(true);

	await set(field(tree, "title"), "Backup window");
	await set(field(tree, "retentionDays"), "soon");
	await submit(tree);
	expect(file).not.toHaveBeenCalled();
	expect(text(tree)).toContain("Retention days must be a number.");

	await set(field(tree, "retentionDays"), "");
	await submit(tree);
	expect(file).toHaveBeenCalledTimes(1);
	// The hub's own check has the last word, and the form stays for another try.
	expect(text(tree)).toContain(
		"Ancharr did not accept these answers. Invalid action input.",
	);
	expect(tree.root.findAllByType("form")).toHaveLength(1);
	expect(field(tree, "title").props.value).toBe("Backup window");
	await act(async () => tree.unmount());
});

it("sends nothing while offline", async () => {
	const file = vi.fn(async (_input: Filed) => ({ job: pending }));
	const tree = await mount(form, file, true);
	expect(tree.root.findByProps({ type: "submit" }).props.disabled).toBe(true);
	await submit(tree);
	expect(file).not.toHaveBeenCalled();
	expect(text(tree)).toContain("You are offline.");
	await act(async () => tree.unmount());
});

it("reads forms from the hub's tool results of this turn only, never from the answer's words", () => {
	const result = (toolCallId: string, content: unknown, state?: string) => ({
		type: "tool-result",
		toolCallId,
		content,
		state,
	});
	const call = (id: string, name: string) => ({ type: "tool-call", id, name });
	const messages = [
		{ role: "user", parts: [{ type: "text", content: "Add a note" }] },
		{
			role: "assistant",
			parts: [call("old", "owner_form"), result("old", JSON.stringify(form))],
		},
		{ role: "user", parts: [{ type: "text", content: "And another" }] },
		{
			role: "assistant",
			parts: [
				call("a", "owner_form"),
				result("a", JSON.stringify(form)),
				// Another tool's result, a failed call and a malformed result are not forms.
				call("b", "kb_search"),
				result("b", JSON.stringify(form)),
				call("c", "owner_form"),
				result("c", JSON.stringify(form), "error"),
				call("d", "owner_form"),
				result("d", '{"action":"kb_record_fact"}'),
				{ type: "text", content: JSON.stringify(form) },
			],
		},
	];
	expect(turnForms(messages, 3)).toEqual([{ ...form, key: "a" }]);
	expect(turnForms(messages, 1)).toEqual([{ ...form, key: "old" }]);
	expect(turnForms(messages, 0)).toEqual([]);
});

it("shows a plan by what it does and each value by name, with what is in force now", () => {
	const decide = vi.fn();
	const html = renderToStaticMarkup(
		<ProposalCard job={pending} busy={false} decide={decide} open />,
	);
	for (const shown of [
		"Change a routine · routine:storage-capacity",
		"From Hub AI",
		"What it would set",
		">Interval minutes</dt>",
		">15</dd>",
		"In force now",
		">60</dd>",
		">Yes</dd>",
		"Approve and apply",
	])
		expect(html).toContain(shown);
	// Named rows, not the raw record, and words instead of the tool's name.
	expect(html).not.toContain("&quot;intervalMinutes&quot;");
	expect(html).not.toContain("<pre");
	expect(html).not.toContain("routine_configure_propose");
	expect(html).toContain(
		'aria-label="Reject: Change a routine, routine:storage-capacity"',
	);
	// A plan that replaces nothing has no old value to show.
	expect(
		renderToStaticMarkup(
			<ProposalCard
				job={{ ...pending, current: null }}
				busy={false}
				decide={decide}
			/>,
		),
	).not.toContain("In force now");
	// Lists and records stay whole, and still readable.
	const nested = renderToStaticMarkup(
		<ProposalCard
			job={{ ...pending, input: { events: ["a", "b"] }, current: undefined }}
			busy={false}
			decide={decide}
		/>,
	);
	expect(nested).toContain(">Events</dt>");
	expect(nested).toContain(">a, b</dd>");
	// A record inside a record, as a knowledge entry is, is rows of its own: never the raw record.
	const entry = renderToStaticMarkup(
		<PlanValues
			value={{
				host: { id: "nas", pinned: false, note: null, tags: [] },
				links: [{ from: "nas", to: "router" }],
			}}
		/>,
	);
	for (const shown of [
		">Host</dt>",
		">Id</dt>",
		">nas</dd>",
		">No</dd>",
		">Not set</dd>",
		">None</dd>",
		">Links</dt>",
		">1</dt>",
		">router</dd>",
	])
		expect(entry).toContain(shown);
	expect(entry).not.toContain("&quot;");
	expect(entry).not.toContain("{");
});

it("approves exactly the plan on the card, and sends a scene to its own page instead", async () => {
	const decide = vi.fn();
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<ProposalCard job={pending} busy={false} decide={decide} />);
	});
	const approve = tree.root
		.findAllByType("button")
		.find((node) => flat(node.props.children) === "Approve and apply");
	await act(async () => approve?.props.onClick());
	// The same job, so the hash that is sent is the one of the plan that was shown.
	expect(decide).toHaveBeenCalledWith(pending, "approve");
	await act(async () => tree.unmount());
	const scene = renderToStaticMarkup(
		<ProposalCard
			job={{ ...pending, action: "home_turn_on_scene", current: null }}
			busy={false}
			decide={decide}
		/>,
	);
	expect(scene).toContain("Review in Smart home");
	expect(scene).not.toContain("Approve and apply");
});

it("writes out hidden direction characters wherever a plan shows a name or a value", () => {
	// Right-to-left override: "safe\u202Etxt.exe" reads as "safeexe.txt" on screen.
	const turned = "safe\u202Etxt.exe";
	expect(showHidden(turned)).toEqual({
		text: "safe⟦U+202E⟧txt.exe",
		found: true,
	});
	expect(showHidden("plain")).toEqual({ text: "plain", found: false });
	// Unicode's whole list of characters a reader is not shown, by code point: a soft hyphen, a
	// variation selector, and a tag character beyond the first 65,536.
	expect(showHidden("a\u00ADb\uFE0Fc\u{E0001}d").text).toBe(
		"a⟦U+00AD⟧b⟦U+FE0F⟧c⟦U+E0001⟧d",
	);
	for (const char of [
		"\u061C",
		"\u200B",
		"\u200F",
		"\u202A",
		"\u2066",
		"\u2069",
		"\uFEFF",
	])
		expect(
			showHidden(`a${char}b`).found,
			char.codePointAt(0)?.toString(16),
		).toBe(true);
	const values = renderToStaticMarkup(
		<PlanValues value={{ name: turned, tags: [turned] }} />,
	);
	expect(values).not.toContain("\u202E");
	expect(values.match(/⟦U\+202E⟧/g)).toHaveLength(2);
	expect(values).toContain("hidden characters that can change how text reads");
	expect(
		renderToStaticMarkup(<PlanValues value={{ name: "plain" }} />),
	).not.toContain("hidden characters");
	const card = renderToStaticMarkup(
		<ProposalCard
			job={{
				...pending,
				target: `connection:${turned}`,
				input: { name: turned },
				current: { name: `old${turned}` },
			}}
			busy={false}
			decide={() => undefined}
		/>,
	);
	expect(card).not.toContain("\u202E");
	// The name, the new value, the old value, and the spoken name of the Reject button.
	expect(card.match(/⟦U\+202E⟧/g)).toHaveLength(4);
	expect(card).toContain("The name above holds hidden characters");
	// The fields the owner fills in on the card, the notes line and a preference's own words too.
	const keyed = renderToStaticMarkup(
		<ProposalCard
			job={{
				...pending,
				action: "preference_propose",
				input: { topic: "t", value: turned },
				current: null,
				notes: turned,
				needs: {
					key: "required",
					sentTo: `http://${turned}`,
					address: turned,
					recorded: turned,
					previous: turned,
					deviceName: turned,
				},
			}}
			busy={false}
			decide={() => undefined}
		/>,
	);
	expect(keyed).not.toContain("\u202E");
	expect(keyed.match(/⟦U\+202E⟧/g)?.length).toBeGreaterThanOrEqual(8);
});

it("says what it could not read, and whose word the notes are", () => {
	const card = (more: Partial<Job>) =>
		renderToStaticMarkup(
			<ProposalCard
				job={{ ...pending, current: undefined, ...more }}
				busy={false}
				decide={() => undefined}
			/>,
		);
	// A plan whose old value the hub could not read never looks like one that replaces nothing.
	const unread = card({ currentUnread: true });
	expect(unread).toContain("In force now");
	expect(unread).toContain("Ancharr could not read what is in force now.");
	expect(card({ current: null })).not.toContain("In force now");
	// The hub saw the assistant read these.
	expect(card({ notes: "hint" })).toContain(
		"In this conversation, the assistant had read notes that nobody has confirmed: hint.",
	);
	// With a form the page named them, so the card does not say the assistant read them.
	const filed = card({ notes: "hint", notesFrom: "form" });
	expect(filed).toContain(
		"Notes from this chat that nobody has confirmed: hint.",
	);
	expect(filed).not.toContain("the assistant had read");
});

it("writes out hidden characters in the question, a filled-in value and a refusal", async () => {
	vi.stubGlobal("document", { getElementById: () => null });
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(
			<ActionFormCard
				form={{
					...form,
					question: "Safe\u202Etxt.exe?",
					values: { ...form.values, title: "Back\u200Bup" },
				}}
				file={() =>
					Promise.reject(
						Response.json({ error: "No note bad\u2066id" }, { status: 400 }),
					)
				}
				review={() => null}
			/>,
		);
	});
	expect(text(tree)).toContain("Safe⟦U+202E⟧txt.exe?");
	expect(text(tree)).toContain("The question above holds hidden characters");
	expect(text(tree)).toContain("This holds hidden characters: Back⟦U+200B⟧up");
	const title = tree.root.findAll(
		({ type, props }) => type === "input" && props.value === "Back\u200Bup",
	)[0];
	expect(title.props["aria-describedby"]).toContain("-f-title-hidden");
	await act(async () =>
		tree.root.findByType("form").props.onSubmit({ preventDefault() {} }),
	);
	expect(text(tree)).toContain("No note bad⟦U+2066⟧id.");
	expect(text(tree)).not.toMatch(/[\u202E\u200B\u2066]/);
	await act(async () => tree.unmount());
});

it("says nothing about hidden characters in a plain form", () => {
	expect(
		renderToStaticMarkup(
			<ActionFormCard
				form={form}
				file={() => new Promise(() => {})}
				review={() => null}
			/>,
		),
	).not.toContain("hidden characters");
});
