import { mkdtempSync, rmSync } from "node:fs";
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
	const post = (command: object, user = "admin") =>
		handleAISettings(
			new Request(`${testOrigin}/api/ai/settings?agent`, {
				method: "POST",
				headers: sessionHeaders(user),
				body: JSON.stringify(command),
			}),
		);
	const changes = () => sqlite.prepare("SELECT total_changes()").pluck().get();
	return { lab, http, post, changes, ranges };
}

it("requires an administrator and an exact small approved LAN, even when another range is approved", async () => {
	const { post, lab, changes } = await hub();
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
	expect(changes()).toBe(before);
});

it("reads only device descriptions on the chosen LAN and leaves setup, providers and inventory untouched", async () => {
	const { post, lab, http, changes, ranges } = await hub();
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
	expect(changes()).toBe(before);
});

it("stops at the next contact when LAN approval is withdrawn", async () => {
	const { post, lab, ranges } = await hub();
	const proof = await testProof("ranges", "u-admin");
	const connect = vi.spyOn(lab, "connect").mockImplementationOnce(async () => {
		ranges.withdrawRange(cidr, proof);
		return "open";
	});
	expect((await post(scan)).status).toBe(409);
	expect(connect).toHaveBeenCalledOnce();
	expect((await post(check)).status).toBe(409);
});

it("withholds results if the administrator lost permission during discovery", async () => {
	const { post } = await hub();
	vi.spyOn(
		await import("#/lib/auth.server"),
		"isStillAdmin",
	).mockResolvedValueOnce(false);
	const response = await post(scan);
	expect(response.status).toBe(403);
	expect(await response.text()).not.toContain(ip);
});

it("reports only TCP reachability for Homebridge without fetching accessories or writing credentials", async () => {
	const { post, lab, http, changes } = await hub();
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
	expect(changes()).toBe(before);
});
