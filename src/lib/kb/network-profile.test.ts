import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testMcpKeys } from "#/lib/test-auth";
import { isPrivateIpv4, networkProfileSchema } from "./network-profile";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** An empty install: no inventory file, so no zone or ingress is recorded. */
async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-network-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { jobs } = await import("#/db/schema");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const post = (body: unknown, token = "admin") =>
		handleActionRequest(
			new Request("https://hub.example.org/", {
				method: "POST",
				headers: sessionHeaders(token),
				body: JSON.stringify(body),
			}),
		);
	const propose = (input: unknown, token?: string) =>
		post({ action: "kb_set_network", input }, token);
	const approveLast = async (token?: string) => {
		const job = db.select().from(jobs).all().at(-1);
		if (!job) throw new Error("no job");
		return post({ approve: job.id, planHash: job.planHash }, token);
	};
	const network = () =>
		sqlite.prepare("SELECT domain, wildcard_target FROM kb_networks").all() as {
			domain: string;
			wildcard_target: string;
		}[];
	const inventory = () =>
		JSON.parse(readFileSync(join(dir, "inventory.json"), "utf8"));
	return {
		dir,
		sqlite,
		propose,
		approveLast,
		network,
		inventory,
		jobs: () => db.select().from(jobs).all(),
		mcp: (args: unknown) => {
			const headers = sessionHeaders(testMcpKeys.propose);
			headers.set("Authorization", `Bearer ${testMcpKeys.propose}`);
			return handleMcpRequest(
				new Request("https://hub.example.org/", {
					method: "POST",
					headers,
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "kb_set_network", arguments: args },
					}),
				}),
			);
		},
	};
}

it("accepts only private zones and canonical RFC 1918 ingress addresses", () => {
	for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.10"])
		expect(isPrivateIpv4(ip)).toBe(true);
	for (const ip of [
		"8.8.8.8",
		"100.64.0.1",
		"172.32.0.1",
		"192.168.01.1",
		"192.168.1.256",
		"192.168.1",
		"fd00::1",
		" 192.168.1.10x",
	])
		expect(isPrivateIpv4(ip)).toBe(false);
	expect(networkProfileSchema.parse({ zone: " Home.ARPA " })).toEqual({
		zone: "home.arpa",
	});
	for (const zone of [
		"lan",
		"home.arpa.",
		"*.home.arpa",
		"-a.home",
		"a..b",
		"",
	])
		expect(networkProfileSchema.safeParse({ zone }).success).toBe(false);
	expect(
		networkProfileSchema.safeParse({ zone: "home.arpa", extra: true }).success,
	).toBe(false);
});

it("lets only a signed-in admin record the first network profile, after approval", async () => {
	const { propose, approveLast, network, jobs } = await setup();
	const input = { zone: "home.arpa", ingress: "192.168.1.10" };
	expect((await propose(input, "nobody")).status).toBe(401);
	expect((await propose(input, "member")).status).toBe(403);
	expect((await propose(input, "banned")).status).toBe(403);
	expect(jobs()).toHaveLength(0);
	expect((await propose(input)).status).toBe(200);
	expect(network()).toHaveLength(0);
	expect((await approveLast("member")).status).toBe(403);
	expect(network()).toHaveLength(0);
	expect((await approveLast()).status).toBe(200);
	expect(network()).toEqual([
		{ domain: "home.arpa", wildcard_target: "192.168.1.10" },
	]);
	expect(jobs().at(-1)?.status).toBe("succeeded");
});

it("rejects invalid zones, public or tailnet ingress and extra fields without proposing", async () => {
	const { propose, jobs } = await setup();
	for (const input of [
		{ zone: "lan" },
		{ zone: "home.arpa", ingress: "8.8.8.8" },
		{ zone: "home.arpa", ingress: "100.64.0.1" },
		{ zone: "home.arpa", ingress: "nas.home.arpa" },
		{ zone: "home.arpa", subnet: "192.168.1.0/24" },
	])
		expect((await propose(input)).status).toBe(400);
	expect(jobs()).toHaveLength(0);
});

it("persists to SQLite and the inventory mirror and never replaces a recorded profile", async () => {
	const { dir, propose, approveLast, network, inventory } = await setup();
	expect((await propose({ zone: "home.arpa" })).status).toBe(200);
	expect((await approveLast()).status).toBe(200);
	expect(network()).toEqual([{ domain: "home.arpa", wildcard_target: "" }]);
	expect(inventory().domain).toBe("home.arpa");
	expect(existsSync(join(dir, "facts.json"))).toBe(false);

	// Same zone, nothing new, or a different zone: refused before any plan exists.
	expect((await propose({ zone: "home.arpa" })).status).toBe(409);
	expect((await propose({ zone: "lab.arpa" })).status).toBe(409);

	// The ingress can be added once to the recorded zone, then never changed here.
	expect(
		(await propose({ zone: "home.arpa", ingress: "10.0.0.8" })).status,
	).toBe(200);
	expect((await approveLast()).status).toBe(200);
	expect(network()).toEqual([
		{ domain: "home.arpa", wildcard_target: "10.0.0.8" },
	]);
	expect(inventory().network.dns.wildcardTarget).toBe("10.0.0.8");
	expect(
		(await propose({ zone: "home.arpa", ingress: "10.0.0.9" })).status,
	).toBe(409);
});

it("refuses a stale approval when the profile changed after the proposal", async () => {
	const { sqlite, propose, approveLast, network } = await setup();
	expect((await propose({ zone: "home.arpa" })).status).toBe(200);
	sqlite.exec(
		"INSERT INTO kb_networks (id, domain) VALUES ('primary', 'other.arpa')",
	);
	expect((await approveLast()).status).toBe(409);
	expect(network()).toEqual([{ domain: "other.arpa", wildcard_target: "" }]);
});

it("lets a proposal-scoped MCP key propose but never apply a profile", async () => {
	const { mcp, jobs, network } = await setup();
	const response = await mcp({ zone: "home.arpa" });
	expect(response.status).toBe(200);
	expect(jobs()).toEqual([
		expect.objectContaining({ action: "kb_set_network", status: "pending" }),
	]);
	expect(network()).toHaveLength(0);
});
