import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { sessionRequest } from "#/lib/owner-request";
import { AddDevice } from "./add-device";
import {
	dxp8800Inventory as inventory,
	syntheticDnsProvider,
} from "./add-device.fixture";
import { needsCheck } from "./reviewed-route";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("#/lib/owner-request", async (original) => ({
	...(await original<typeof import("#/lib/owner-request")>()),
	sessionRequest: vi.fn(),
}));

const device = {
	name: "Backup box",
	ip: "192.0.2.60",
	port: "9443",
	scheme: "https" as const,
	label: "vault",
};
const saveId = "11111111-1111-4111-8111-111111111111";
const routeId = "22222222-2222-4222-8222-222222222222";
const hash = "a".repeat(64);
const revision = "b".repeat(64);
const at = "2026-01-02T03:04:05.000Z";
const https = {
	providerId: "npm-1",
	name: "Proxy",
	address: "192.0.2.10",
	certificate: { id: 3, name: "Home wildcard" },
	accessList: { id: 2, name: "Home only" },
};
const nas: Provider = {
	id: "nas-1",
	driver: "ugreen",
	name: "Backup readings",
	baseUrl: "https://192.0.2.60:9443",
	updatedAt: at,
};

type Command = Record<string, unknown> & {
	action?: string;
	input?: Record<string, unknown>;
	routePreview?: Record<string, unknown>;
	approve?: string;
};
/** What the synthetic server answers; each test changes only its own part. */
let server: {
	suggestion: unknown;
	preview: Record<string, unknown>;
	approve: () => unknown;
};
let sent: Command[];

beforeEach(() => {
	sent = [];
	server = {
		suggestion: { dns: { id: "dns-saved", name: "Private DNS" }, https },
		preview: {},
		approve: () => ({ status: "succeeded" }),
	};
	vi.mocked(sessionRequest).mockImplementation(async (_path, body) => {
		const command = body as Command;
		sent.push(command);
		if (command.routeSuggestion) return { suggestion: server.suggestion };
		if (command.action === "kb_add_device")
			return { job: { id: saveId, planHash: hash, status: "pending" } };
		if (command.approve === saveId)
			return {
				job: {
					id: saveId,
					planHash: hash,
					status: "succeeded",
					steps: [{ name: "verify", status: "succeeded", createdAt: at }],
				},
			};
		const input = command.routePreview ?? command.input;
		const proxied = Boolean(input?.proxy);
		const plan = {
			fqdn: "vault.lab.example",
			recordIp: proxied ? "192.0.2.10" : "192.0.2.60",
			upstream: "https://192.0.2.60:9443",
			zone: "lab.example",
			dns: "create",
			proxy: proxied ? "create" : "off",
		};
		if (command.routePreview)
			return {
				preview: {
					input,
					...plan,
					canApply: true,
					revision,
					...server.preview,
				},
			};
		if (command.action === "provision_private_route")
			return {
				job: {
					id: routeId,
					planHash: hash,
					status: "pending",
					result: null,
					steps: [],
				},
			};
		if (command.approve === routeId) {
			const proxy = sent.some(({ routePreview }) => routePreview?.proxy);
			return {
				job: {
					id: routeId,
					planHash: hash,
					result: {
						...plan,
						recordIp: proxy ? "192.0.2.10" : "192.0.2.60",
						proxy: proxy ? "create" : "off",
						targetType: "host",
						targetId: "backup-box",
						outcome: "succeeded",
						guidance: "Read back.",
						kbRecorded: true,
						verifiedAt: at,
					},
					steps: [],
					...(server.approve() as object),
				},
			};
		}
		throw new Error(`Unexpected ${JSON.stringify(command)}`);
	});
});
afterEach(() => vi.clearAllMocks());

const nodeText = (node: ReactTestInstance): string =>
	node.children
		.map((child) => (typeof child === "string" ? child : nodeText(child)))
		.join(" ")
		.replace(/\s+/g, " ");

async function review(providers: Provider[] = [], label = device.label) {
	const onCheck = vi.fn(async () => true);
	const onSaved = vi.fn(async () => undefined);
	const onUnauthorized = vi.fn();
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<AddDevice
				inventory={inventory}
				sample={false}
				providers={[syntheticDnsProvider(), ...providers]}
				resume={{
					key: "blank",
					values: { ...device, label },
					profile: "generic",
					step: "hostname",
				}}
				onCheck={onCheck}
				onSaved={onSaved}
				onView={() => undefined}
				onOverview={() => undefined}
				onCancel={() => undefined}
				onUnauthorized={onUnauthorized}
			/>,
		);
	});
	if (!tree) throw new Error("Add Device did not mount");
	const { root } = tree;
	const submit = () =>
		act(async () => {
			root.findByType("form").props.onSubmit({
				preventDefault() {},
				stopPropagation() {},
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	await submit();
	const boxes = () =>
		root.findAll(
			(node) => node.type === "input" && node.props.type === "checkbox",
		);
	return {
		text: () => nodeText(root),
		submit,
		boxes,
		clear: (index: number) =>
			act(() => boxes()[index].props.onChange({ target: { checked: false } })),
		onCheck,
		onSaved,
		onUnauthorized,
	};
}
const kinds = () =>
	sent.map(
		(command) =>
			command.action ??
			(command.approve === saveId
				? "approve save"
				: command.approve
					? "approve route"
					: Object.keys(command)[0]),
	);

it("sets up the name, HTTPS and the check after one approval, in order", async () => {
	const view = await review([nas]);
	expect(view.text()).toContain(
		"Private DNS gets the record vault.lab.example → 192.0.2.10, your proxy.",
	);
	expect(view.text()).toContain(
		'with certificate "Home wildcard" and access list "Home only"',
	);
	expect(view.text()).toContain("Monitoring: checks Backup readings once.");
	expect(view.text()).toContain("A Tailscale tag stays a separate approval");
	expect(view.text()).toContain("Approve and set up");
	// The review itself changes nothing.
	expect(kinds()).toEqual(["kb_add_device", "routeSuggestion"]);
	await view.submit();
	expect(kinds().slice(2)).toEqual([
		"approve save",
		"routePreview",
		"provision_private_route",
		"approve route",
	]);
	expect(sent.at(-1)).toEqual({ approve: routeId, planHash: hash });
	expect(view.text()).toContain("vault.lab.example → 192.0.2.10");
	expect(view.text()).toContain("vault.lab.example → https://192.0.2.60:9443");
	expect(view.onSaved).toHaveBeenCalledTimes(2);
	expect(view.onCheck.mock.calls).toEqual([["nas-1"]]);
});

it("does only what is still ticked", async () => {
	const view = await review();
	view.clear(1);
	expect(view.text()).toContain("vault.lab.example → 192.0.2.60.");
	await view.submit();
	expect(
		sent.find(({ routePreview }) => routePreview)?.routePreview,
	).not.toHaveProperty("proxy");
	expect(view.text()).toContain("No HTTPS proxy was chosen");
});

it("saves the device alone once the name is not wanted", async () => {
	const view = await review();
	view.clear(0);
	expect(view.boxes()[1].props).toMatchObject({
		checked: false,
		disabled: true,
	});
	expect(view.text()).toContain("Approve and save device");
	await view.submit();
	expect(kinds().at(-1)).toBe("approve save");
	expect(view.text()).toContain("The name vault is not set up yet");
});

it.each([
	["another address", { recordIp: "192.0.2.99" }, "not what you reviewed"],
	[
		"another upstream",
		{ upstream: "http://192.0.2.60:80" },
		"not what you reviewed",
	],
	[
		"a conflict",
		{ canApply: false, reason: "The name is taken" },
		"The name is taken",
	],
])("stops at %s before any plan, and still runs the check", async (_, preview, why) => {
	server.preview = preview;
	const view = await review([nas]);
	await view.submit();
	expect(kinds()).not.toContain("provision_private_route");
	expect(view.text()).toContain(why);
	expect(view.text()).toContain(
		"Not started, because the private address stopped",
	);
	expect(view.onCheck).toHaveBeenCalledOnce();
});

it("never repeats an approval without an answer", async () => {
	server.approve = () => {
		throw new Response(null, { status: 500 });
	};
	const view = await review();
	await view.submit();
	expect(kinds().filter((kind) => kind === "approve route")).toHaveLength(1);
	expect(view.text()).toContain("Outcome unknown. Ancharr did not retry");
});

it("says what is missing and still saves", async () => {
	server.suggestion = {
		dns: { id: "dns-saved", name: "Private DNS" },
		problem: "No private address of your proxy is recorded.",
	};
	const view = await review();
	expect(view.boxes()).toHaveLength(1);
	expect(view.text()).toContain(
		"No HTTPS yet. No private address of your proxy is recorded.",
	);
	expect(view.text()).toContain("a NAS needs a saved connection");
	// A name set up alone would stand in the way of HTTPS later, so it is not the default.
	expect(view.boxes()[0].props.checked).toBe(false);
	expect(view.text()).toContain("you first remove this record there");
	await view.submit();
	expect(kinds().at(-1)).toBe("approve save");
});

it("keeps the created name and shows the server's account when the proxy refuses", async () => {
	const guidance =
		"NGINX Proxy Manager rejected the proxy host. The DNS record was created and left in place.";
	server.approve = () => ({
		status: "failed",
		result: {
			targetType: "host",
			targetId: "backup-box",
			fqdn: "vault.lab.example",
			recordIp: "192.0.2.10",
			upstream: "https://192.0.2.60:9443",
			zone: "lab.example",
			dns: "create",
			proxy: "create",
			outcome: "failed",
			guidance,
			kbRecorded: false,
		},
		steps: [
			{ name: "route.dns", status: "running", createdAt: at },
			{ name: "route.dns", status: "succeeded", createdAt: at },
			{ name: "route.proxy", status: "running", createdAt: at },
			{ name: "route.proxy", status: "failed", createdAt: at },
		],
	});
	const view = await review();
	await view.submit();
	expect(view.text()).toContain("vault.lab.example → 192.0.2.10");
	expect(view.text()).toContain(guidance);
	expect(view.text()).not.toContain("The server did not confirm this");
});

it("names the check in the review when only an address is saved", async () => {
	const view = await review([nas], "");
	expect(view.text()).toContain("Monitoring: checks Backup readings once.");
	expect(view.text()).toContain("without a name or HTTPS");
	expect(view.text()).not.toContain("does not contact");
	await view.submit();
	expect(kinds()).toEqual(["kb_add_device", "approve save"]);
	expect(view.onCheck.mock.calls).toEqual([["nas-1"]]);
});

it("says so without a check when only an address is saved", async () => {
	const view = await review([], "");
	expect(view.text()).toContain("does not contact");
	await view.submit();
	expect(view.onCheck).not.toHaveBeenCalled();
});

it("stops everything once the sign-in ended, and the receipt says so", async () => {
	server.approve = () => {
		throw new Response(null, { status: 401 });
	};
	const view = await review([nas]);
	await view.submit();
	expect(view.onUnauthorized).toHaveBeenCalledOnce();
	expect(view.text()).toContain(
		"Your sign-in ended before the server answered",
	);
	expect(view.onCheck).not.toHaveBeenCalled();
});

it("checks only connections without a good recent reading", () => {
	const now = Date.parse(at);
	const reading = { ok: true, checkedAt: at, detail: "", items: [] };
	const read = { ...nas, reading };
	expect(needsCheck([nas, read], now)).toEqual([nas]);
	expect(
		needsCheck([{ ...nas, reading: { ...reading, ok: false } }], now),
	).toHaveLength(1);
	expect(needsCheck([read], now + 27 * 3_600_000)).toHaveLength(1);
});
