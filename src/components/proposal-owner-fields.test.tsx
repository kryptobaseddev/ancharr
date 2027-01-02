import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Job } from "./action-journal";
import { AssistantChanges } from "./assistant-changes";
import { ProposalActions } from "./hub-ai";
import { ProposalOwnerFields } from "./proposal-owner-fields";

const job: Job = {
	id: "00000000-0000-4000-8000-000000000001",
	target: "connection:Proxy",
	action: "connection_save",
	actor: "hub-ai",
	input: {},
	planHash: "a".repeat(64),
	status: "pending",
	createdAt: "2026-01-01T00:00:00.000Z",
	expiresAt: "2026-01-01T00:30:00.000Z",
};
it("lists what the assistant changed with an undo, and nothing once it is undone", () => {
	const list = (canUndo: boolean) =>
		renderToStaticMarkup(
			<AssistantChanges
				jobs={[{ ...job, action: "connection_save", canUndo }]}
				busy={false}
				onUndo={async () => undefined}
			/>,
		);
	expect(list(true)).toContain("Saved a connection · connection:Proxy");
	expect(list(true)).toContain("Undo");
	expect(list(false)).toBe("");
});

const render = (needs: Job["needs"]) =>
	renderToStaticMarkup(
		<ProposalActions
			job={{ ...job, needs }}
			busy={false}
			decide={() => undefined}
		/>,
	);

it("asks for a key on the card, naming the only address it is sent to", () => {
	const html = render({
		key: "required",
		identity: true,
		sentTo: "http://192.168.1.8:81",
	});
	expect(html).toContain("<form");
	expect(html).toContain("http://192.168.1.8:81");
	expect(html).toMatch(/type="password"[^>]*required/);
	expect(html).toContain("User name");
	expect(html).toContain('type="submit"');
});

it("shows where a connection goes, what is recorded there and where it was, with or without a key", () => {
	const html = render({
		sentTo: "http://192.168.1.99:2019",
		recorded: "NAS (nas)",
		previous: "http://192.168.1.8:2019",
	});
	expect(html).toContain("http://192.168.1.99:2019");
	expect(html).toContain("NAS (nas)");
	expect(html).toContain("http://192.168.1.8:2019");
	expect(html).not.toContain("<input");
	// A name goes to one address only, and the card says which.
	expect(
		render({
			key: "optional",
			sentTo: "https://radarr.home.example",
			address: "192.168.1.20",
		}).match(/radarr\.home\.example<\/strong> at 192\.168\.1\.20/g),
	).toHaveLength(2);
	expect(render({ sentTo: "http://192.168.1.9", recorded: null })).toContain(
		"No device you have recorded",
	);
});

it("says when a proposal followed notes nobody confirmed", () => {
	const html = renderToStaticMarkup(
		<ProposalActions
			job={{ ...job, notes: "hint" }}
			busy={false}
			decide={() => undefined}
		/>,
	);
	expect(html).toContain("In this conversation");
	expect(html).toContain("nobody has confirmed: hint");
	expect(html).not.toContain("cannot tell");
	expect(
		renderToStaticMarkup(
			<ProposalActions
				job={{ ...job, actor: "mcp" }}
				busy={false}
				decide={() => undefined}
			/>,
		),
	).toContain("cannot tell which notes this agent had read");
});

it("asks for the device name before a Tailscale tag, and for nothing when approving is enough", () => {
	expect(render({ deviceName: "nas.example.ts.net" })).toContain(
		"Type nas.example.ts.net to confirm",
	);
	for (const needs of [null, undefined])
		expect(render(needs)).not.toMatch(/<form|<input/);
});

it("gives two cards of one job their own inputs and labels", () => {
	const needs = {
		key: "required" as const,
		identity: true,
		deviceName: "nas.example.org",
	};
	const html = renderToStaticMarkup(
		<>
			<ProposalOwnerFields job={{ ...job, needs }} />
			<ProposalOwnerFields job={{ ...job, needs }} />
		</>,
	);
	const all = (pattern: RegExp) =>
		[...html.matchAll(pattern)].map((match) => match[1]);
	const ids = all(/<input[^>]*\bid="([^"]+)"/g);
	expect(ids).toHaveLength(6);
	expect(new Set(ids).size).toBe(6);
	expect(all(/<label[^>]*\bfor="([^"]+)"/g)).toEqual(ids);
});
