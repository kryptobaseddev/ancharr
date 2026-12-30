import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { simulatedLab } from "#/lib/discovery/simulated-lab";
import { speak } from "#/lib/discovery/simulated-speaker";
import {
	seedApprovedRanges,
	sessionHeaders,
	stubAuth,
	testOrigin,
	testProof,
} from "#/lib/test-auth";

const cidr = "192.168.1.0/30";
const ip = "192.168.1.1";
const scan = { op: "discover-devices", cidr };
const check = { op: "check-bridge", ip, port: 8581 };

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.doUnmock("#/lib/discovery/transport.server");
});

async function hub() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-device-scan-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	const lab = simulatedLab({
		[ip]: {
			ports: { 80: null, 8581: null },
			udp: (port, payload) =>
				speak(
					{
						host: "Printer",
						services: [
							{
								type: "_ipp._tcp",
								instance: "Office",
								txt: { ty: "Brother HL-L2350DW" },
							},
						],
					},
					port,
					payload,
				),
		},
	});
	vi.doMock("#/lib/discovery/transport.server", () => ({ nodeTransport: lab }));
	const http = vi.spyOn(lab, "http");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	seedApprovedRanges(sqlite, [cidr, "10.0.0.0/16", "100.64.0.0/24"]);
	const ranges = await import("#/lib/discovery/approved-scope.server");
	const { handleAISettings } = await import("#/lib/ai/settings.server");
	await import("./http.server");
	const post = (command: object, user = "admin", signal?: AbortSignal) =>
		handleAISettings(
			new Request(`${testOrigin}/api/ai/settings?agent`, {
				method: "POST",
				headers: sessionHeaders(user),
				body: JSON.stringify(command),
				...(signal && { signal }),
			}),
		);
	const changes = () =>
		Number(sqlite.prepare("SELECT total_changes()").pluck().get());
	const audit = () =>
		sqlite
			.prepare(
				"SELECT actor, action, target, args_json AS argsJson, outcome, detail, user_id AS userId FROM audit_log ORDER BY id",
			)
			.all() as {
			actor: string;
			action: string;
			target: string | null;
			argsJson: string;
			outcome: string;
			detail: string | null;
			userId: string | null;
		}[];
	return { lab, http, post, changes, audit, ranges };
}

it("requires an administrator and an exact small approved LAN, even when another range is approved", async () => {
	const { post, lab, changes, audit } = await hub();
	const before = changes();
	for (const command of [scan, check]) {
		expect((await post(command, "member")).status).toBe(403);
		expect((await post(command, "")).status).toBe(401);
		expect((await post({ ...command, token: "not accepted" })).status).toBe(
			400,
		);
	}
	for (const value of [
		"8.8.8.0/24",
		"100.64.0.0/24",
		"192.168.1.0/24",
		"10.0.0.0/16",
		"10.0.0.0/24",
	])
		expect((await post({ ...scan, cidr: value })).status).toBe(409);
	for (const address of ["8.8.8.8", "100.64.0.1", "192.168.2.1", "localhost"])
		expect((await post({ ...check, ip: address })).status).toBe(409);
	for (const port of [0, 65536, "8581"])
		expect((await post({ ...check, port })).status).toBe(400);
	expect(lab.contacted.size).toBe(0);
	expect(audit()).toEqual([]);
	expect(changes()).toBe(before);
});

it("reads only device descriptions on the chosen LAN and leaves setup, providers and inventory untouched", async () => {
	const { post, lab, http, changes, audit, ranges } = await hub();
	const excepted = "192.168.1.2";
	ranges.neverContact(excepted, await testProof("ranges", "u-admin"));
	const before = changes();
	expect((await post({ ...check, ip: excepted })).status).toBe(409);
	const response = await post(scan);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		partial: false,
		devices: [{ ip, says: { kind: "Printer", product: "Brother HL-L2350DW" } }],
	});
	expect(lab.contacted).toEqual(new Set([ip]));
	expect(lab.reverse).toEqual([]);
	expect(lab.resolved).toEqual([]);
	expect(http).not.toHaveBeenCalled();
	const scanAudit = audit().filter((row) =>
		row.action.startsWith("setup.discover_devices."),
	);
	expect(scanAudit).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr, partial: false, deviceCount: 1 }),
			outcome: "ok",
			detail: "completed",
			userId: "u-admin",
		},
	]);
	// Only the two scan audit rows were written; setup, providers, and inventory remain untouched.
	expect(changes()).toBe(before + scanAudit.length);
});

it("stops at the next contact when LAN approval is withdrawn", async () => {
	const { post, lab, ranges, audit } = await hub();
	const proof = await testProof("ranges", "u-admin");
	const connect = vi.spyOn(lab, "connect").mockImplementationOnce(async () => {
		ranges.withdrawRange(cidr, proof);
		return "open";
	});
	expect((await post(scan)).status).toBe(409);
	expect(connect).toHaveBeenCalledOnce();
	expect((await post(check)).status).toBe(409);
	const scanAudit = audit().filter((row) =>
		row.action.startsWith("setup.discover_devices."),
	);
	expect(scanAudit).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "denied",
			detail: "scope_changed",
			userId: "u-admin",
		},
	]);
	expect(audit().filter((row) => row.action === "setup.check_bridge")).toEqual(
		[],
	);
});

it("withholds results if the administrator lost permission during discovery", async () => {
	const { post, audit } = await hub();
	vi.spyOn(
		await import("#/lib/auth.server"),
		"isStillAdmin",
	).mockResolvedValueOnce(false);
	const response = await post(scan);
	expect(response.status).toBe(403);
	expect(await response.text()).not.toContain(ip);
	expect(audit()).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "denied",
			detail: "role_changed",
			userId: "u-admin",
		},
	]);
	expect(JSON.stringify(audit())).not.toContain("Brother");
});

it("withholds a Homebridge result if administrator permission changes during the check", async () => {
	const { post, audit } = await hub();
	vi.spyOn(
		await import("#/lib/auth.server"),
		"isStillAdmin",
	).mockResolvedValueOnce(false);
	const response = await post(check);
	expect(response.status).toBe(403);
	expect(await response.json()).toEqual({
		error: "Administrator session changed.",
	});
	expect((await post(check)).status).toBe(200);
	expect(audit()).toEqual([
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581 }),
			outcome: "denied",
			detail: "role_changed",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581, result: "open" }),
			outcome: "ok",
			detail: "open",
			userId: "u-admin",
		},
	]);
});

it("withholds a Homebridge result and audits denied if LAN approval is withdrawn while connect is in flight", async () => {
	const { post, lab, ranges, audit } = await hub();
	const secondIp = "192.168.1.2";
	const secondCheck = { ...check, ip: secondIp };
	let resolveFirst!: (value: "open") => void;
	let resolveSecond!: (value: "open") => void;
	const connect = vi
		.spyOn(lab, "connect")
		.mockImplementationOnce(
			() =>
				new Promise<"open">((resolve) => {
					resolveFirst = resolve;
				}),
		)
		.mockImplementationOnce(
			() =>
				new Promise<"open">((resolve) => {
					resolveSecond = resolve;
				}),
		);

	// Exact address blocked via never-contact while TCP connect is in flight.
	const exactPending = post(check);
	await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
	ranges.neverContact(ip, await testProof("ranges", "u-admin"));
	resolveFirst("open");
	const exactBlocked = await exactPending;
	expect(exactBlocked.status).toBe(409);
	const exactBody = await exactBlocked.text();
	expect(JSON.parse(exactBody)).toEqual({
		error: "Approval changed during the check.",
	});
	expect(exactBody).not.toContain("open");

	// Withdrawing the approved LAN range while a check is in flight also denies.
	const rangePending = post(secondCheck);
	await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
	ranges.withdrawRange(cidr, await testProof("ranges", "u-admin"));
	resolveSecond("open");
	const rangeWithdrawn = await rangePending;
	expect(rangeWithdrawn.status).toBe(409);
	const rangeBody = await rangeWithdrawn.text();
	expect(JSON.parse(rangeBody)).toEqual({
		error: "Approval changed during the check.",
	});
	expect(rangeBody).not.toContain("open");

	// Subsequent check on the withdrawn address is refused pre-connect with no new connect or audit row.
	expect((await post(secondCheck)).status).toBe(409);
	expect(connect).toHaveBeenCalledTimes(2);
	expect(audit().filter((row) => row.action === "setup.check_bridge")).toEqual([
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581 }),
			outcome: "denied",
			detail: "scope_changed",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${secondIp}:8581`,
			argsJson: JSON.stringify({ ip: secondIp, port: 8581 }),
			outcome: "denied",
			detail: "scope_changed",
			userId: "u-admin",
		},
	]);
});

it("reports only TCP reachability for Homebridge without fetching accessories or writing credentials", async () => {
	const { post, lab, http, changes, audit } = await hub();
	const before = changes();
	const connect = vi.spyOn(lab, "connect");
	for (const [target, result] of [
		[check, "open"],
		[{ ...check, port: 8582 }, "refused"],
		[{ ...check, ip: "192.168.1.2" }, "timeout"],
	] as const) {
		const response = await post(target);
		expect(await response.json()).toEqual({ result });
		expect(connect).toHaveBeenLastCalledWith(
			target.ip,
			target.port,
			2000,
			expect.any(AbortSignal),
		);
	}
	expect(connect).toHaveBeenCalledTimes(3);
	expect(http).not.toHaveBeenCalled();
	expect(lab.asked).toEqual([]);
	expect(audit()).toEqual([
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581, result: "open" }),
			outcome: "ok",
			detail: "open",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8582`,
			argsJson: JSON.stringify({ ip, port: 8582, result: "refused" }),
			outcome: "ok",
			detail: "refused",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: "192.168.1.2:8581",
			argsJson: JSON.stringify({
				ip: "192.168.1.2",
				port: 8581,
				result: "timeout",
			}),
			outcome: "ok",
			detail: "timeout",
			userId: "u-admin",
		},
	]);
	expect(JSON.stringify(audit())).not.toContain("test_session");
	// Only the three bridge-check audit rows were written.
	expect(changes()).toBe(before + 3);
});

it("rate-limits check-bridge per administrator and audits transport errors", async () => {
	const { post, lab, audit } = await hub();
	const connect = vi.spyOn(lab, "connect");
	for (let i = 0; i < 60; i++) {
		const response = await post(check);
		expect(response.status).toBe(200);
	}
	const throttled = await post(check);
	expect(throttled.status).toBe(429);
	expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThan(0);
	expect(connect).toHaveBeenCalledTimes(60);
	expect(audit()).toHaveLength(60);

	// Rate limit is per-user: a second administrator is unaffected and gets their own attribution.
	const other = await post(check, "second");
	expect(other.status).toBe(200);
	expect(connect).toHaveBeenCalledTimes(61);
	expect(audit().at(-1)).toEqual({
		actor: "ui",
		action: "setup.check_bridge",
		target: `${ip}:8581`,
		argsJson: JSON.stringify({ ip, port: 8581, result: "open" }),
		outcome: "ok",
		detail: "open",
		userId: "u-second",
	});

	connect.mockRejectedValueOnce(new Error("synthetic socket failure"));
	const failed = await post(check, "second");
	expect(failed.status).toBe(503);
	expect(audit().at(-1)).toEqual({
		actor: "ui",
		action: "setup.check_bridge",
		target: `${ip}:8581`,
		argsJson: JSON.stringify({ ip, port: 8581 }),
		outcome: "error",
		detail: "error",
		userId: "u-second",
	});
});

it("enforces organization single-flight and audits bounded partial and failed scans", async () => {
	const { post, lab, audit } = await hub();
	let releaseConnect!: () => void;
	const entered = new Promise<void>((resolve) => {
		vi.spyOn(lab, "connect").mockImplementationOnce(async () => {
			resolve();
			await new Promise<void>((done) => {
				releaseConnect = done;
			});
			return "open";
		});
	});
	const first = post(scan);
	await entered;
	const concurrent = await post(scan, "second");
	expect(concurrent.status).toBe(409);
	expect(await concurrent.json()).toEqual({
		error: "Another device scan is running.",
	});
	// Only the active scan's start row exists while in flight.
	expect(audit()).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
	]);
	releaseConnect();
	expect((await first).status).toBe(200);
	expect(audit().at(-1)).toEqual({
		actor: "ui",
		action: "setup.discover_devices.finish",
		target: cidr,
		argsJson: JSON.stringify({ cidr, partial: false, deviceCount: 1 }),
		outcome: "ok",
		detail: "completed",
		userId: "u-admin",
	});

	// Verify 45-second budget is preserved and partial / failed runs emit finish audit rows.
	const engine = await import("#/lib/discovery/engine");
	const runSpy = vi
		.spyOn(engine, "runDiscovery")
		.mockResolvedValueOnce({
			run: {
				id: "run-partial",
				scope: { ranges: [], excluded: [] },
				budget: {
					maxDurationMs: 45_000,
					maxContacts: 100,
					concurrency: 4,
					perHostDelayMs: 0,
					timeoutMs: 400,
					pace: "normal",
				},
				status: "budget-exhausted",
				startedAt: "2026-12-30T00:00:00.000Z",
			},
			observations: [],
			candidates: [],
			leads: [],
			coverage: { total: 2, answered: [ip], unanswered: ["192.168.1.2"] },
		})
		.mockResolvedValueOnce({
			run: {
				id: "run-failed",
				scope: { ranges: [], excluded: [] },
				budget: {
					maxDurationMs: 45_000,
					maxContacts: 100,
					concurrency: 4,
					perHostDelayMs: 0,
					timeoutMs: 400,
					pace: "normal",
				},
				status: "failed",
				startedAt: "2026-12-30T00:00:00.000Z",
				error: "synthetic engine error",
			},
			observations: [],
			candidates: [],
			leads: [],
			coverage: { total: 2, answered: [], unanswered: [ip, "192.168.1.2"] },
		});

	const partialRes = await post(scan);
	expect(partialRes.status).toBe(200);
	expect(await partialRes.json()).toMatchObject({ partial: true });
	expect(runSpy).toHaveBeenNthCalledWith(
		1,
		expect.objectContaining({
			devicesOnly: true,
			budget: { maxDurationMs: 45_000, timeoutMs: 400 },
		}),
	);
	expect(audit().slice(-2)).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr, partial: true, deviceCount: 1 }),
			outcome: "ok",
			detail: "partial",
			userId: "u-admin",
		},
	]);

	const failedRes = await post(scan, "second");
	expect(failedRes.status).toBe(503);
	expect(audit().slice(-2)).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-second",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "error",
			detail: "failed",
			userId: "u-second",
		},
	]);

	// Single-flight lock is released after failure so another scan can start.
	runSpy.mockRestore();
	expect((await post(scan)).status).toBe(200);
});

it("audits cancelled and omits any port timeout when check-bridge runs with an aborted signal on the real connect transport", async () => {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-bridge-abort-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	seedApprovedRanges(sqlite, [cidr]);
	const { handleAISettings } = await import("#/lib/ai/settings.server");
	const createConnection = vi.spyOn(net, "createConnection");
	const audit = () =>
		sqlite
			.prepare(
				"SELECT actor, action, target, args_json AS argsJson, outcome, detail, user_id AS userId FROM audit_log ORDER BY id",
			)
			.all();
	const postWithSignal = (signal: AbortSignal) =>
		handleAISettings(
			new Request(`${testOrigin}/api/ai/settings?agent`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify(check),
				signal,
			}),
		);

	// Already-aborted request never opens a socket and audits cancelled instead of timeout.
	const preAborted = new AbortController();
	preAborted.abort();
	const first = await postWithSignal(preAborted.signal);
	expect(first.status).toBe(499);
	expect(await first.json()).toEqual({ error: "Bridge check cancelled." });
	expect(createConnection).not.toHaveBeenCalled();

	// Mid-flight abort through the real nodeTransport.connect (which resolves "timeout" on abort)
	// still audits cancelled with no network result, using a synthetic socket so no live network is touched.
	const midFlight = new AbortController();
	createConnection.mockImplementationOnce(() => {
		const fakeSocket = Object.assign(new EventEmitter(), {
			setTimeout: vi.fn(),
			destroy: vi.fn(),
		});
		queueMicrotask(() => midFlight.abort());
		return fakeSocket as unknown as net.Socket;
	});
	const second = await postWithSignal(midFlight.signal);
	expect(second.status).toBe(499);
	expect(await second.json()).toEqual({ error: "Bridge check cancelled." });
	expect(createConnection).toHaveBeenCalledOnce();

	expect(audit()).toEqual([
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581 }),
			outcome: "ok",
			detail: "cancelled",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581 }),
			outcome: "ok",
			detail: "cancelled",
			userId: "u-admin",
		},
	]);
});

it("audits cancelled instead of error when check-bridge throws after request.signal aborts", async () => {
	const { post, lab, audit } = await hub();
	const controller = new AbortController();
	vi.spyOn(lab, "connect").mockImplementationOnce(async () => {
		controller.abort();
		throw new Error("synthetic aborted transport rejection");
	});
	const response = await post(check, "admin", controller.signal);
	expect(response.status).toBe(499);
	expect(await response.json()).toEqual({ error: "Bridge check cancelled." });
	expect(audit()).toEqual([
		{
			actor: "ui",
			action: "setup.check_bridge",
			target: `${ip}:8581`,
			argsJson: JSON.stringify({ ip, port: 8581 }),
			outcome: "ok",
			detail: "cancelled",
			userId: "u-admin",
		},
	]);
});

it("audits cancelled scans from engine status and keeps completed scans labelled completed if the client disconnects during role recheck", async () => {
	const { post, lab, audit } = await hub();

	// Abort during the scan itself -> engine marks run cancelled.
	const duringScan = new AbortController();
	vi.spyOn(lab, "connect").mockImplementationOnce(async () => {
		duringScan.abort();
		return "timeout";
	});
	const cancelledRes = await post(scan, "admin", duringScan.signal);
	expect(cancelledRes.status).toBe(200);
	expect(await cancelledRes.json()).toMatchObject({ partial: true });
	expect(audit().slice(-2)).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr, partial: true, deviceCount: 0 }),
			outcome: "ok",
			detail: "cancelled",
			userId: "u-admin",
		},
	]);

	// Scan finishes cleanly, then client disconnects while isStillAdmin resolves -> still "completed".
	const afterComplete = new AbortController();
	vi.spyOn(
		await import("#/lib/auth.server"),
		"isStillAdmin",
	).mockImplementationOnce(async () => {
		afterComplete.abort();
		return true;
	});
	const completedRes = await post(scan, "admin", afterComplete.signal);
	expect(completedRes.status).toBe(200);
	expect(await completedRes.json()).toMatchObject({ partial: false });
	expect(audit().slice(-2)).toEqual([
		{
			actor: "ui",
			action: "setup.discover_devices.start",
			target: cidr,
			argsJson: JSON.stringify({ cidr }),
			outcome: "ok",
			detail: "started",
			userId: "u-admin",
		},
		{
			actor: "ui",
			action: "setup.discover_devices.finish",
			target: cidr,
			argsJson: JSON.stringify({ cidr, partial: false, deviceCount: 1 }),
			outcome: "ok",
			detail: "completed",
			userId: "u-admin",
		},
	]);
});

it("evaluates the per-user check-bridge limiter before range validation and network work", async () => {
	const { post, lab, audit, ranges } = await hub();
	const connect = vi.spyOn(lab, "connect");
	const unapproved = { ...check, ip: "192.168.2.1" };

	// Non-admin attempts are rejected at auth and do not consume administrator quota.
	expect((await post(unapproved, "member")).status).toBe(403);

	// 60 refused addresses still consume the admin's limiter quota before reaching the network.
	for (let i = 0; i < 60; i++) {
		expect((await post(unapproved)).status).toBe(409);
	}
	expect(connect).not.toHaveBeenCalled();
	expect(audit()).toEqual([]);

	const rangeRefusalSpy = vi.spyOn(ranges, "rangeRefusal");
	const throttledRefused = await post(unapproved);
	expect(throttledRefused.status).toBe(429);
	expect(Number(throttledRefused.headers.get("retry-after"))).toBeGreaterThan(
		0,
	);
	const throttledApproved = await post(check);
	expect(throttledApproved.status).toBe(429);
	expect(rangeRefusalSpy).not.toHaveBeenCalled();
	expect(connect).not.toHaveBeenCalled();
	expect(audit()).toEqual([]);

	// Another administrator still has their own unaffected allowance.
	expect((await post(check, "second")).status).toBe(200);
	expect(connect).toHaveBeenCalledOnce();
});
