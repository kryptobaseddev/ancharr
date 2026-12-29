import { afterEach, describe, expect, it, vi } from "vitest";
import {
	cleanup,
	createContainerFetch,
	createNames,
	creationCommands,
	OPT_IN_ENV,
	PINNED_IMAGES,
	preflight,
	runSmoke,
	sanitizeMessage,
	verifyIsolation,
	type Docker,
	type ImageEvidence,
} from "./t232-disposable-smoke";

const names = createNames("0123456789abcdef01");
const runId = "0123456789abcdef01";
const ok = (stdout = "") => Promise.resolve({ stdout, stderr: "" });

function safePreflight(existing?: { kind: string; name: string }) {
	const calls: string[][] = [];
	const docker = vi.fn<Docker>((args) => {
		calls.push(args);
		if (args[0] === "context") return ok('"unix:///tmp/docker.sock"');
		if (args[0] === "info")
			return ok(
				JSON.stringify({ OSType: "linux", ServerVersion: "29.10.2", Driver: "overlay2" }),
			);
		if (args[1] === "inspect") {
			if (existing && args[0] === existing.kind && args[2] === existing.name)
				return ok(JSON.stringify([{ Name: existing.name }]));
			return Promise.reject(new Error(`No such object: ${args[2]}`));
		}
		return Promise.reject(new Error(`unexpected docker command: ${args.join(" ")}`));
	});
	return { docker, calls };
}

afterEach(() => {
	vi.restoreAllMocks();
	delete process.env[OPT_IN_ENV];
});

describe("opt-in and preflight", () => {
	it("does not call Docker without explicit opt-in", async () => {
		const { docker } = safePreflight();
		const report = await runSmoke(docker);
		expect(report.result).toBe("refused");
		expect(report.error).toContain(`${OPT_IN_ENV}=1`);
		expect(docker).not.toHaveBeenCalled();
		expect(report.cleanup).toEqual([]);
	});

	it("refuses every pre-existing target before pulling or creating", async () => {
		process.env[OPT_IN_ENV] = "1";
		const { docker, calls } = safePreflight({ kind: "container", name: names.dns });
		await expect(preflight(docker, names)).rejects.toThrow(
			`pre-existing container ${names.dns}`,
		);
		expect(calls.every((args) => !["pull", "run", "create", "rm"].includes(args[0]))).toBe(true);
	});

	it("refuses remote or malformed Docker state before target inspection", async () => {
		await expect(
			preflight(safePreflight().docker, names, { DOCKER_HOST: "tcp://192.168.1.4:2375" }),
		).rejects.toThrow("non-local DOCKER_HOST");
		const docker = vi.fn<Docker>((args) => {
			if (args[0] === "context") return ok('"ssh://example.test"');
			return Promise.reject(new Error("must not continue"));
		});
		await expect(preflight(docker, names, {})).rejects.toThrow("non-local Docker context");
		expect(docker).toHaveBeenCalledTimes(1);
	});
});

describe("resource construction and isolation", () => {
	it("uses only exact pinned images, an internal network and named disposable volumes", () => {
		const commands = creationCommands(names, runId, {
			dnsPassword: "synthetic-dns-password",
			npmEmail: "admin@example.test",
			npmPassword: "synthetic-npm-password",
		});
		const network = commands[0].args;
		expect(network.slice(0, 5)).toEqual(["network", "create", "--internal", "--driver", "bridge"]);
		const runs = commands.filter(({ args }) => args[0] === "run");
		expect(runs.map(({ args }) => args.at(-1))).toEqual([
			PINNED_IMAGES.dns,
			PINNED_IMAGES.proxy,
		]);
		for (const { args } of commands) {
			expect(args).not.toContain("--publish");
			expect(args).not.toContain("-p");
			expect(args).not.toContain("--publish-all");
			expect(args.some((arg) => arg.includes(":/") && !arg.startsWith("t332-"))).toBe(false);
		}
		for (const { args } of runs) expect(args).not.toContain("bridge");
		expect(commands.filter(({ args }) => args[0] === "volume")).toHaveLength(3);
	});

	const images: ImageEvidence[] = [
		{ reference: PINNED_IMAGES.dns, id: "sha256:dns", repoDigests: ["dns@sha256:1"] },
		{ reference: PINNED_IMAGES.proxy, id: "sha256:npm", repoDigests: ["npm@sha256:2"] },
	];

	function isolationFixture(change?: {
		internal?: boolean;
		portBindings?: Record<string, unknown>;
		mountType?: string;
	}) {
		const network = {
			Id: "network-id",
			Name: names.network,
			Internal: change?.internal ?? true,
			Driver: "bridge",
			Labels: { "dev.ancharr.t332.run": runId },
			IPAM: { Config: [{ Subnet: "172.30.0.0/24" }] },
			Containers: { "dns-id": {}, "npm-id": {} },
		};
		const container = (
			name: string,
			id: string,
			reference: string,
			image: string,
			ip: string,
			mounts: Record<string, string>,
		) => ({
			Id: id,
			Name: `/${name}`,
			Image: image,
			Config: { Image: reference, Labels: { "dev.ancharr.t332.run": runId } },
			HostConfig: {
				NetworkMode: names.network,
				PublishAllPorts: false,
				PortBindings: change?.portBindings ?? {},
			},
			NetworkSettings: {
				Ports: {},
				Networks: { [names.network]: { IPAddress: ip } },
			},
			State: { Running: true },
			Mounts: Object.entries(mounts).map(([Name, Destination]) => ({
				Type: change?.mountType ?? "volume",
				Name,
				Destination,
			})),
		});
		const values: Record<string, unknown> = {
			[names.network]: network,
			[names.dns]: container(
				names.dns,
				"dns-id",
				PINNED_IMAGES.dns,
				"sha256:dns",
				"172.30.0.2",
				{ [names.dnsVolume]: "/etc/dns" },
			),
			[names.proxy]: container(
				names.proxy,
				"npm-id",
				PINNED_IMAGES.proxy,
				"sha256:npm",
				"172.30.0.3",
				{
					[names.proxyData]: "/data",
					[names.proxyCertificates]: "/etc/letsencrypt",
				},
			),
		};
		const docker = vi.fn<Docker>((args) => ok(JSON.stringify([values[args[2]]])));
		return docker;
	}

	it("proves internal networking, no published ports and only named volumes", async () => {
		const result = await verifyIsolation(isolationFixture(), names, runId, images);
		expect(result).toMatchObject({
			dnsIp: "172.30.0.2",
			proxyIp: "172.30.0.3",
			subnet: "172.30.0.0/24",
		});
	});

	it("fails closed on external networks, published ports or bind mounts", async () => {
		for (const change of [
			{ internal: false },
			{ portBindings: { "81/tcp": [{ HostPort: "8081" }] } },
			{ mountType: "bind" },
		]) {
			await expect(
				verifyIsolation(isolationFixture(change), names, runId, images),
			).rejects.toThrow(/isolation|storage/);
		}
	});
});

describe("request and report safety", () => {
	it("allowlists only the two disposable provider origins", async () => {
		const docker = vi.fn<Docker>();
		const isolated = createContainerFetch(docker, names.proxy, [
			"http://172.30.0.2:5380",
			"http://172.30.0.3:81",
		]);
		await expect(isolated("http://192.168.1.8:5380/api/user/login")).rejects.toThrow(
			"outside the disposable network",
		);
		await expect(isolated("https://example.com")).rejects.toThrow(
			"outside the disposable network",
		);
		expect(docker).not.toHaveBeenCalled();
	});

	it("redacts generated credentials and PEM material from errors", () => {
		const message = sanitizeMessage(
			new Error("failed synthetic-password -----BEGIN KEY-----\nsecret\n-----END KEY-----"),
			["synthetic-password"],
		);
		expect(message).toBe("failed [redacted] [redacted]");
	});
});

describe("cleanup", () => {
	it("removes only tracked resources with this run's labels and verifies absence", async () => {
		type Key = string;
		const state = new Map<Key, Record<string, unknown>>();
		const ownLabels = {
			"dev.ancharr.t332.run": runId,
			"dev.ancharr.t332.task": "T332",
		};
		state.set(`container:${names.dns}`, {
			Id: "dns-id",
			Name: `/${names.dns}`,
			Config: { Labels: ownLabels },
		});
		state.set(`volume:${names.dnsVolume}`, { Name: names.dnsVolume, Labels: ownLabels });
		state.set(`volume:${names.proxyData}`, {
			Name: names.proxyData,
			Labels: { "dev.ancharr.t332.run": "another-run" },
		});
		state.set(`network:${names.network}`, {
			Id: "network-id",
			Name: names.network,
			Labels: ownLabels,
		});
		const calls: string[][] = [];
		const docker = vi.fn<Docker>((args) => {
			calls.push(args);
			if (args[1] === "inspect") {
				const value = state.get(`${args[0]}:${args[2]}`);
				return value
					? ok(JSON.stringify([value]))
					: Promise.reject(new Error(`No such object: ${args[2]}`));
			}
			if (args[0] === "rm") state.delete(`container:${args[2]}`);
			if (args[1] === "rm") state.delete(`${args[0]}:${args[2]}`);
			return ok();
		});
		const result = await cleanup(docker, runId, [
			{ kind: "network", name: names.network, id: "network-id" },
			{ kind: "volume", name: names.dnsVolume },
			{ kind: "volume", name: names.proxyData },
			{ kind: "container", name: names.dns, id: "dns-id" },
			{ kind: "container", name: names.proxy, id: "missing-id" },
			{ kind: "volume", name: names.proxyCertificates },
		]);
		expect(result).toEqual([
			{ kind: "container", name: names.dns, id: "dns-id", action: "removed", verifiedAbsent: true },
			{ kind: "container", name: names.proxy, id: "missing-id", action: "absent", verifiedAbsent: true },
			{ kind: "volume", name: names.dnsVolume, action: "removed", verifiedAbsent: true },
			{ kind: "volume", name: names.proxyData, action: "refused", verifiedAbsent: false },
			{ kind: "volume", name: names.proxyCertificates, action: "absent", verifiedAbsent: true },
			{ kind: "network", name: names.network, id: "network-id", action: "removed", verifiedAbsent: true },
		]);
		expect(calls.some((args) => args.includes("prune"))).toBe(false);
		expect(calls).not.toContainEqual(["volume", "rm", names.proxyData]);
		expect(state.has(`volume:${names.proxyData}`)).toBe(true);
	});
});
