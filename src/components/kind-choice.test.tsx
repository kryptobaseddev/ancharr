import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { KindChoice, saveKind, undoKind } from "./kind-choice";

const job = "11111111-1111-4111-8111-111111111111";
const planHash = "a".repeat(64);
const answer = (status: string, id = job) =>
	Response.json({ job: { id, planHash, status } });

function hub(...answers: Response[]) {
	const sent: unknown[] = [];
	vi.stubGlobal("fetch", async (path: string, { body }: RequestInit) => {
		expect(path).toBe("/api/actions");
		sent.push(JSON.parse(String(body)));
		return answers.shift() ?? Response.error();
	});
	return sent;
}
afterEach(() => {
	vi.unstubAllGlobals();
});

it("saves the kind through the normal change and its approval", async () => {
	const sent = hub(answer("pending"), answer("succeeded"));
	expect(await saveKind("box", "Printer")).toBe(job);
	expect(sent).toEqual([
		{ action: "kb_save", input: { host: { id: "box", role: "Printer" } } },
		{ approve: job, planHash },
	]);
});

it("claims a save only when the hub confirms it", async () => {
	const other = "22222222-2222-4222-8222-222222222222";
	for (const [answers, text] of [
		[[Response.json({}, { status: 409 })], /Nothing was saved/],
		[[Response.json({}, { status: 500 })], /Nothing was saved/],
		[
			[answer("pending"), Response.json({}, { status: 409 })],
			/Nothing was saved/,
		],
		[
			[answer("pending"), Response.json({}, { status: 500 })],
			/Could not confirm/,
		],
		[[answer("pending"), answer("pending")], /Could not confirm/],
		[[answer("pending"), answer("succeeded", other)], /Could not confirm/],
	] as const) {
		hub(...answers);
		await expect(saveKind("box", "TV")).rejects.toMatchObject({
			text: expect.stringMatching(text),
		});
	}
	hub(Response.json({}, { status: 401 }));
	await expect(saveKind("box", "TV")).rejects.toMatchObject({ text: null });
});

it("undoes the change by its own number", async () => {
	const sent = hub(answer("succeeded"));
	const refresh = vi.fn(async () => undefined);
	expect(await undoKind(job, refresh)).toBeNull();
	expect(sent).toEqual([{ undo: job }]);
	expect(refresh).toHaveBeenCalledTimes(1);
	// Refused: the page reads what is recorded now, and says why.
	hub(Response.json({}, { status: 409 }));
	expect(await undoKind(job, refresh)).toMatch(/nothing was undone/);
	expect(refresh).toHaveBeenCalledTimes(2);
	hub(Response.json({}, { status: 500 }));
	await expect(undoKind(job, refresh)).rejects.toMatchObject({
		text: expect.stringMatching(/Could not confirm/),
	});
});

it("offers every other kind, and keeping it, for one that is recorded", () => {
	const show = (kind: string, asked: boolean) =>
		renderToStaticMarkup(
			<KindChoice
				hostId="box"
				unknown={false}
				kind={kind}
				change={{
					asked,
					button: { current: null },
					onDone: () => undefined,
				}}
				onSaved={async () => undefined}
				onUnauthorized={() => undefined}
			/>,
		);
	expect(show("NAS", false)).toBe("");
	const html = show("NAS", true);
	expect(html).toContain("What is this?");
	expect(html).toContain(">Printer</button>");
	expect(html).not.toContain(">NAS</button>");
	expect(html).toMatch(/Keep (<!-- -->)?NAS</);
	expect(show("NAS / Compute Node", true)).toContain(">NAS</button>");
});

it("asks only while nobody has said what it is", () => {
	const show = (
		unknown: boolean,
		proposed?: Parameters<typeof KindChoice>[0]["proposed"],
	) =>
		renderToStaticMarkup(
			<KindChoice
				proposed={proposed}
				hostId="box"
				kind={unknown ? "Kind not known" : "Printer"}
				unknown={unknown}
				onSaved={async () => undefined}
				onUnauthorized={() => undefined}
			/>,
		);
	expect(show(true)).toContain("Say what it is");
	expect(show(true)).toContain("could not tell");
	expect(show(false)).toBe("");
	// The device's own word is offered, and one press makes it the owner's.
	const offered = show(true, { kind: "Printer", product: "Example P1" });
	expect(offered).toContain(
		"Says it is a printer (Example P1). That is the device&#x27;s own word, and nobody has confirmed it.",
	);
	expect(offered).toMatch(/Yes, save as (<!-- -->)?Printer</);
	expect(offered).toContain("It is something else");
	const product = show(true, { product: "Example <b>P1</b>" });
	expect(product).toContain("Says it is “Example &lt;b&gt;P1&lt;/b&gt;”");
	expect(product).not.toContain("Yes, save as");
	expect(product).toContain("Say what it is");
	expect(show(false, { kind: "Printer" })).toBe("");
});
