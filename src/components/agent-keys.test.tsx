import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { AgentKeys } from "./agent-keys";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: () => ({
			data: { user: { email: "ada@example.test" } },
			refetch: vi.fn(async () => undefined),
		}),
	},
}));
vi.mock("./fresh-session", async (original) => ({
	...(await original<typeof import("./fresh-session")>()),
	FreshSessionDialog: () => null,
}));

// The real one needs a browser's own form elements.
vi.mock("#/components/ui/select", () => ({
	Select: () => null,
	SelectContent: () => null,
	SelectItem: () => null,
	SelectTrigger: () => null,
	SelectValue: () => null,
}));

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
});

const key = {
	id: "k-1",
	name: "Desk agent",
	maskedKey: "ak_…1234",
	prefix: "ak_",
	scope: "read",
	enabled: true,
	createdAt: "2026-12-28T08:00:00.000Z",
	expiresAt: null,
	lastRequest: null,
};

/** The screen with a hub that refuses writes as given until `allow()`. */
async function show(refusal: object) {
	const { FreshSessionDialog } = await import("./fresh-session");
	const writes: string[] = [];
	let allowed = false;
	vi.stubGlobal("navigator", { onLine: true });
	vi.stubGlobal("window", { confirm: () => true });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_: unknown, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (method === "GET") return Response.json({ keys: [key] });
			writes.push(`${method} ${init?.body}`);
			if (!allowed) return Response.json(refusal, { status: 403 });
			return method === "POST"
				? Response.json(
						{ key: { ...key, id: "k-2", name: "New agent" }, secret: "s3cret" },
						{ status: 201 },
					)
				: Response.json({ ok: true, id: key.id });
		}),
	);
	await act(async () => {
		tree = create(<AgentKeys />);
	});
	const { root } = tree as ReactTestRenderer;
	const dialogs = () => root.findAllByType(FreshSessionDialog);
	return {
		root,
		writes,
		dialogs,
		text: () => JSON.stringify(tree?.toJSON()),
		signInAgain: () => {
			allowed = true;
			return act(async () => dialogs()[0].props.onVerified());
		},
		create: async () => {
			await act(async () =>
				root
					.findByProps({ name: "name", maxLength: 32 })
					.props.onChange({ target: { value: "New agent" } }),
			);
			await act(async () =>
				root.findByType("form").props.onSubmit({ preventDefault() {} }),
			);
		},
		revoke: () =>
			act(async () => {
				const button = root
					.findAllByType("button")
					.find(({ props }) =>
						[props.children].flat().some((part) => /Revoke/.test(String(part))),
					);
				if (!button) throw new Error("no revoke button");
				await button.props.onClick();
			}),
	};
}

const stale = { code: "SESSION_NOT_FRESH", error: "Sign in again" };

it("asks to sign in again for an old session, then finishes what was asked", async () => {
	const creating = await show(stale);
	await creating.create();
	expect(creating.dialogs()).toHaveLength(1);
	expect(creating.dialogs()[0].props.email).toBe("ada@example.test");
	expect(creating.text()).toContain("Desk agent");
	await creating.signInAgain();
	expect(creating.dialogs()).toHaveLength(0);
	expect(creating.writes).toHaveLength(2);
	expect(creating.writes[1]).toBe(creating.writes[0]);
	expect(creating.text()).toContain("s3cret");

	const revoking = await show(stale);
	await revoking.revoke();
	expect(revoking.text()).toContain("It still works until then.");
	await revoking.signInAgain();
	expect(revoking.writes).toEqual([
		'DELETE {"id":"k-1"}',
		'DELETE {"id":"k-1"}',
	]);
	expect(revoking.text()).not.toContain("ak_…1234");
});

it("creates nothing when the person left the page while signing in again", async () => {
	const left = await show(stale);
	await left.create();
	const { onVerified } = left.dialogs()[0].props;
	await act(async () => tree?.unmount());
	await onVerified();
	expect(left.writes).toHaveLength(1);
});

it("does nothing more when the person cancels, and offers no sign-in for another refusal", async () => {
	const cancelled = await show(stale);
	await cancelled.revoke();
	await act(async () => cancelled.dialogs()[0].props.onCancel());
	expect(cancelled.dialogs()).toHaveLength(0);
	expect(cancelled.writes).toHaveLength(1);
	expect(cancelled.text()).toContain("ak_…1234");

	const acting = await show({
		error: "Impersonated sessions cannot manage agent keys",
	});
	await acting.create();
	expect(acting.dialogs()).toHaveLength(0);
	expect(acting.text()).toContain("Stop impersonating");
	expect(acting.text()).toContain("ak_…1234");

	const refused = await show({ error: "Forbidden" });
	await refused.revoke();
	expect(refused.dialogs()).toHaveLength(0);
	expect(refused.text()).toContain("Sign in with your owner account");
});
