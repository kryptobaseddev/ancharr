import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
	applyRouteProviders,
	inspectRouteProviders,
	type RouteSpec,
} from "../src/lib/adapters/route-providers.server";

export const OPT_IN_ENV = "T232_DISPOSABLE_SMOKE";
export const PINNED_IMAGES = {
	dns: "technitium/dns-server:15.6.2",
	proxy: "jc21/nginx-proxy-manager:2.17.1",
} as const;

const RUN_LABEL = "dev.ancharr.t332.run";
const TASK_LABEL = "dev.ancharr.t332.task";
const MAX_DOCKER_OUTPUT = 4 * 1024 * 1024;

type ResourceKind = "container" | "network" | "volume";
type DockerResult = { stdout: string; stderr: string };
type DockerOptions = { input?: string; signal?: AbortSignal };
export type Docker = (
	args: string[],
	options?: DockerOptions,
) => Promise<DockerResult>;

export interface RunNames {
	network: string;
	dns: string;
	proxy: string;
	dnsVolume: string;
	proxyData: string;
	proxyCertificates: string;
}

export interface ImageEvidence {
	reference: string;
	id: string;
	repoDigests: string[];
}

interface CreatedResource {
	kind: ResourceKind;
	name: string;
	id?: string;
}

export interface CleanupEvidence {
	kind: ResourceKind;
	name: string;
	action: "removed" | "absent" | "refused" | "error";
	verifiedAbsent: boolean;
}

interface SmokeReport {
	task: "T332";
	runId: string;
	result: "passed" | "failed" | "refused";
	startedAt: string;
	finishedAt?: string;
	images: ImageEvidence[];
	isolation?: unknown;
	adapters?: unknown;
	resources: RunNames;
	cleanup: CleanupEvidence[];
	error?: string;
}

const asRecord = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const asList = (value: unknown): unknown[] =>
	Array.isArray(value) ? value : [];
const text = (value: unknown): string =>
	typeof value === "string" ? value : "";

export function sanitizeMessage(error: unknown, secrets: string[] = []): string {
	let message = error instanceof Error ? error.message : String(error);
	for (const secret of secrets) {
		if (secret) message = message.split(secret).join("[redacted]");
	}
	return message
		.replace(/(INITIAL_ADMIN_PASSWORD|DNS_SERVER_ADMIN_PASSWORD)=\S+/g, "$1=[redacted]")
		.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[redacted]")
		.slice(0, 500);
}

const executeDocker: Docker = (args, options = {}) =>
	new Promise((resolve, reject) => {
		const child = spawn("docker", args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: process.env,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			options.signal?.removeEventListener("abort", abort);
			if (error) reject(error);
			else resolve({ stdout, stderr });
		};
		const abort = () => {
			child.kill("SIGKILL");
			finish(options.signal?.reason ?? new Error("Docker command aborted"));
		};
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
			if (stdout.length + stderr.length > MAX_DOCKER_OUTPUT) {
				child.kill("SIGKILL");
				finish(new Error("Docker output exceeded the safety limit"));
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
			if (stdout.length + stderr.length > MAX_DOCKER_OUTPUT) {
				child.kill("SIGKILL");
				finish(new Error("Docker output exceeded the safety limit"));
			}
		});
		child.once("error", (error) => finish(error));
		child.once("close", (code) => {
			if (code === 0) finish();
			else
				finish(
					new Error(
						`docker ${args.join(" ")} failed (${code ?? "unknown"}): ${stderr.trim()}`,
					),
				);
		});
		child.stdin.once("error", () => undefined);
		child.stdin.end(options.input);
	});

export function createNames(runId = randomBytes(9).toString("hex")): RunNames {
	if (!/^[a-f0-9]{18}$/.test(runId)) throw new Error("Invalid T332 run id");
	return {
		network: `t332-${runId}-net`,
		dns: `t332-${runId}-dns`,
		proxy: `t332-${runId}-npm`,
		dnsVolume: `t332-${runId}-dns-data`,
		proxyData: `t332-${runId}-npm-data`,
		proxyCertificates: `t332-${runId}-npm-certificates`,
	};
}

function labels(runId: string): string[] {
	return [`--label`, `${RUN_LABEL}=${runId}`, `--label`, `${TASK_LABEL}=T332`];
}

export function creationCommands(
	names: RunNames,
	runId: string,
	credentials: { dnsPassword: string; npmEmail: string; npmPassword: string },
): { resource: CreatedResource; args: string[] }[] {
	return [
		{
			resource: { kind: "network", name: names.network },
			args: [
				"network",
				"create",
				"--internal",
				"--driver",
				"bridge",
				...labels(runId),
				names.network,
			],
		},
		...[names.dnsVolume, names.proxyData, names.proxyCertificates].map(
			(name) => ({
				resource: { kind: "volume" as const, name },
				args: ["volume", "create", ...labels(runId), name],
			}),
		),
		{
			resource: { kind: "container", name: names.dns },
			args: [
				"run",
				"--detach",
				"--rm",
				"--name",
				names.dns,
				"--network",
				names.network,
				"--network-alias",
				"technitium",
				...labels(runId),
				"--env",
				`DNS_SERVER_ADMIN_PASSWORD=${credentials.dnsPassword}`,
				"--volume",
				`${names.dnsVolume}:/etc/dns`,
				"--tmpfs",
				"/tmp:rw,nosuid,size=64m",
				"--security-opt",
				"no-new-privileges:true",
				"--pids-limit",
				"256",
				PINNED_IMAGES.dns,
			],
		},
		{
			resource: { kind: "container", name: names.proxy },
			args: [
				"run",
				"--detach",
				"--rm",
				"--name",
				names.proxy,
				"--network",
				names.network,
				"--network-alias",
				"npm",
				...labels(runId),
				"--env",
				`INITIAL_ADMIN_EMAIL=${credentials.npmEmail}`,
				"--env",
				`INITIAL_ADMIN_PASSWORD=${credentials.npmPassword}`,
				"--volume",
				`${names.proxyData}:/data`,
				"--volume",
				`${names.proxyCertificates}:/etc/letsencrypt`,
				"--tmpfs",
				"/tmp:rw,nosuid,size=128m",
				"--security-opt",
				"no-new-privileges:true",
				"--pids-limit",
				"512",
				PINNED_IMAGES.proxy,
			],
		},
	];
}

async function inspect(
	docker: Docker,
	kind: ResourceKind,
	name: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		const result = await docker([kind, "inspect", name]);
		const parsed: unknown = JSON.parse(result.stdout);
		const value = asRecord(asList(parsed)[0]);
		if (Object.keys(value).length === 0)
			throw new Error(`Docker returned no ${kind} inspection`);
		return value;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/No such (object|container|network|volume)|\bnot found\b/i.test(message))
			return undefined;
		throw error;
	}
}

export async function preflight(
	docker: Docker,
	names: RunNames,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const host = env.DOCKER_HOST?.trim();
	if (host && !/^(unix|npipe):\/\//.test(host))
		throw new Error("Refusing a non-local DOCKER_HOST");
	const context = await docker([
		"context",
		"inspect",
		"--format",
		"{{json .Endpoints.docker.Host}}",
	]);
	const endpoint = text(JSON.parse(context.stdout));
	if (!/^(unix|npipe):\/\//.test(endpoint))
		throw new Error("Refusing a non-local Docker context");
	const infoResult = await docker(["info", "--format", "{{json .}}"]);
	const info = asRecord(JSON.parse(infoResult.stdout));
	if (
		info.OSType !== "linux" ||
		!text(info.ServerVersion) ||
		text(info.Driver) === ""
	)
		throw new Error("Docker daemon is not in a safe supported state");
	for (const [kind, targets] of [
		["container", [names.dns, names.proxy]],
		["network", [names.network]],
		[
			"volume",
			[names.dnsVolume, names.proxyData, names.proxyCertificates],
		],
	] as const) {
		for (const name of targets) {
			if (await inspect(docker, kind, name))
				throw new Error(`Refusing pre-existing ${kind} ${name}`);
		}
	}
}

async function imageEvidence(docker: Docker): Promise<ImageEvidence[]> {
	const references = Object.values(PINNED_IMAGES);
	const result = await docker(["image", "inspect", ...references]);
	const values = asList(JSON.parse(result.stdout));
	if (values.length !== references.length)
		throw new Error("Pinned image inspection was incomplete");
	return references.map((reference) => {
		const image = values.find(
			(value) =>
				asList(asRecord(value).RepoTags).includes(reference),
		);
		if (!image) throw new Error(`Pinned image ${reference} was not resolved`);
		const repoDigests = asList(asRecord(image).RepoDigests).filter(
			(value): value is string => typeof value === "string",
		);
		const id = text(asRecord(image).Id);
		if (!id.startsWith("sha256:") || repoDigests.length === 0)
			throw new Error(`Pinned image ${reference} has no verifiable digest`);
		return { reference, id, repoDigests };
	});
}

export async function verifyIsolation(
	docker: Docker,
	names: RunNames,
	runId: string,
	images: ImageEvidence[],
): Promise<{
	network: Record<string, unknown>;
	containers: Record<string, unknown>[];
	dnsIp: string;
	proxyIp: string;
	subnet: string;
}> {
	const network = await inspect(docker, "network", names.network);
	if (!network) throw new Error("Created network is absent");
	const networkConfig = asRecord(network);
	if (
		networkConfig.Name !== names.network ||
		networkConfig.Internal !== true ||
		networkConfig.Driver !== "bridge" ||
		asRecord(networkConfig.Labels)[RUN_LABEL] !== runId
	)
		throw new Error("Created network failed isolation checks");
	const containers: Record<string, unknown>[] = [];
	for (const [name, reference, mounts] of [
		[names.dns, PINNED_IMAGES.dns, { [names.dnsVolume]: "/etc/dns" }],
		[
			names.proxy,
			PINNED_IMAGES.proxy,
			{
				[names.proxyData]: "/data",
				[names.proxyCertificates]: "/etc/letsencrypt",
			},
		],
	] as const) {
		const value = await inspect(docker, "container", name);
		if (!value) throw new Error(`Created container ${name} is absent`);
		const config = asRecord(value.Config);
		const host = asRecord(value.HostConfig);
		const settings = asRecord(value.NetworkSettings);
		const networks = asRecord(settings.Networks);
		if (
			config.Image !== reference ||
			asRecord(config.Labels)[RUN_LABEL] !== runId ||
			!images.some(
				(image) => image.reference === reference && image.id === text(value.Image),
			) ||
			host.PublishAllPorts === true ||
			Object.keys(asRecord(host.PortBindings)).length > 0 ||
			Object.values(asRecord(settings.Ports)).some((binding) => binding !== null) ||
			host.NetworkMode !== names.network ||
			Object.keys(networks).join(",") !== names.network
		)
			throw new Error(`Container ${name} failed isolation checks`);
		const actualMounts = Object.fromEntries(
			asList(value.Mounts).map((mount) => {
				const item = asRecord(mount);
				return [text(item.Name), text(item.Destination)];
			}),
		);
		if (
			JSON.stringify(actualMounts) !== JSON.stringify(mounts) ||
			asList(value.Mounts).some((mount) => asRecord(mount).Type !== "volume")
		)
			throw new Error(`Container ${name} has unexpected storage`);
		if (asRecord(value.State).Running !== true)
			throw new Error(`Container ${name} is not running`);
		containers.push(value);
	}
	const attached = Object.keys(asRecord(networkConfig.Containers)).sort();
	const expected = containers.map((value) => text(value.Id)).sort();
	if (JSON.stringify(attached) !== JSON.stringify(expected))
		throw new Error("Network contains an unexpected container");
	const address = (container: Record<string, unknown>) =>
		text(
			asRecord(
				asRecord(asRecord(container.NetworkSettings).Networks)[names.network],
			).IPAddress,
		);
	const dnsIp = address(containers[0]);
	const proxyIp = address(containers[1]);
	const subnet = text(
		asRecord(asList(asRecord(networkConfig.IPAM).Config)[0]).Subnet,
	);
	if (!dnsIp || !proxyIp || !subnet)
		throw new Error("Isolated containers have no usable private addressing");
	return { network: networkConfig, containers, dnsIp, proxyIp, subnet };
}

const BRIDGE_SCRIPT = `
let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
try {
	const response = await fetch(request.url, {
		method: request.method,
		headers: request.headers,
		body: request.body === null ? undefined : Buffer.from(request.body, "base64"),
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	const body = Buffer.from(await response.arrayBuffer());
	process.stdout.write(JSON.stringify({
		status: response.status,
		headers: Object.fromEntries(response.headers),
		body: body.toString("base64"),
	}));
} catch {
	process.stderr.write("isolated provider request failed");
	process.exitCode = 1;
}`;

export function createContainerFetch(
	docker: Docker,
	proxyContainer: string,
	allowedOrigins: readonly string[],
): typeof fetch {
	const allowed = new Set(allowedOrigins);
	return async (input, init = {}) => {
		const url = new URL(String(input));
		if (
			url.protocol !== "http:" ||
			!allowed.has(url.origin) ||
			url.username ||
			url.password
		)
			throw new Error("Refusing a provider request outside the disposable network");
		const method = (init.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "POST")
			throw new Error("Refusing an unexpected provider method");
		if (init.body !== undefined && init.body !== null && typeof init.body !== "string")
			throw new Error("Isolated transport accepts text request bodies only");
		const result = await docker(
			[
				"exec",
				"--interactive",
				proxyContainer,
				"node",
				"--input-type=module",
				"--eval",
				BRIDGE_SCRIPT,
			],
			{
				input: JSON.stringify({
					url: url.href,
					method,
					headers: Object.fromEntries(new Headers(init.headers)),
					body:
						typeof init.body === "string"
							? Buffer.from(init.body).toString("base64")
							: null,
				}),
				signal: init.signal ?? undefined,
			},
		);
		const response = asRecord(JSON.parse(result.stdout));
		const status = Number(response.status);
		if (!Number.isInteger(status) || status < 100 || status > 599)
			throw new Error("Isolated transport returned a malformed response");
		return new Response(Buffer.from(text(response.body), "base64").toString("utf8"), {
			status,
			headers: asRecord(response.headers) as Record<string, string>,
		});
	};
}

async function requestJson(
	fetchImpl: typeof fetch,
	origin: string,
	path: string,
	options: { method?: "GET" | "POST"; body?: string; token?: string } = {},
): Promise<unknown> {
	const response = await fetchImpl(`${origin}${path}`, {
		method: options.method ?? "GET",
		headers: {
			accept: "application/json",
			...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
			...(options.body?.startsWith("{")
				? { "content-type": "application/json" }
				: options.body
					? { "content-type": "application/x-www-form-urlencoded" }
					: {}),
		},
		body: options.body,
		redirect: "error",
	});
	if (!response.ok) throw new Error(`Provider setup returned HTTP ${response.status}`);
	const value: unknown = await response.json();
	return value;
}

async function waitFor<T>(label: string, read: () => Promise<T>): Promise<T> {
	const deadline = Date.now() + 180_000;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			return await read();
		} catch (error) {
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, 1_000));
		}
	}
	throw new Error(
		`${label} did not become ready: ${sanitizeMessage(lastError)}`,
	);
}

async function loginDns(
	fetchImpl: typeof fetch,
	origin: string,
	password: string,
): Promise<string> {
	const body = asRecord(
		await requestJson(fetchImpl, origin, "/api/user/login", {
			method: "POST",
			body: new URLSearchParams({
				user: "admin",
				pass: password,
				includeInfo: "true",
			}).toString(),
		}),
	);
	if (body.status !== "ok" || !text(body.token))
		throw new Error("Technitium refused synthetic login");
	return text(body.token);
}

async function loginNpm(
	fetchImpl: typeof fetch,
	origin: string,
	identity: string,
	password: string,
): Promise<string> {
	const body = asRecord(
		await requestJson(fetchImpl, origin, "/api/tokens", {
			method: "POST",
			body: JSON.stringify({ identity, secret: password }),
		}),
	);
	if (!text(body.token)) throw new Error("NPM refused synthetic login");
	return text(body.token);
}

function multipart(
	boundary: string,
	files: { name: string; filename: string; contents: string }[],
): string {
	return `${files
		.map(
			(file) =>
				`--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: application/x-pem-file\r\n\r\n${file.contents}\r\n`,
		)
		.join("")}--${boundary}--\r\n`;
}

async function setupNpm(
	docker: Docker,
	fetchImpl: typeof fetch,
	names: RunNames,
	origin: string,
	token: string,
	fqdn: string,
	subnet: string,
): Promise<{ accessListId: number; certificateId: number }> {
	const access = asRecord(
		await requestJson(fetchImpl, origin, "/api/nginx/access-lists", {
			method: "POST",
			token,
			body: JSON.stringify({
				name: `T332 disposable ${names.proxy}`,
				satisfy_any: false,
				pass_auth: false,
				items: [],
				clients: [
					{ directive: "allow", address: subnet },
					{ directive: "deny", address: "all" },
				],
			}),
		}),
	);
	const accessListId = Number(access.id);
	if (!Number.isSafeInteger(accessListId) || accessListId < 1)
		throw new Error("NPM did not create the disposable access list");
	const certificate = asRecord(
		await requestJson(fetchImpl, origin, "/api/nginx/certificates", {
			method: "POST",
			token,
			body: JSON.stringify({
				provider: "other",
				nice_name: `T332 ${fqdn}`,
				domain_names: [fqdn],
				meta: {},
			}),
		}),
	);
	const certificateId = Number(certificate.id);
	if (!Number.isSafeInteger(certificateId) || certificateId < 1)
		throw new Error("NPM did not create the disposable certificate entry");
	const base = `/tmp/t232-${randomBytes(6).toString("hex")}`;
	const certPath = `${base}.crt`;
	const keyPath = `${base}.key`;
	try {
		await docker([
			"exec",
			names.proxy,
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"2",
			"-subj",
			`/CN=${fqdn}`,
			"-addext",
			`subjectAltName=DNS:${fqdn}`,
			"-keyout",
			keyPath,
			"-out",
			certPath,
		]);
		const [cert, key] = await Promise.all([
			docker(["exec", names.proxy, "cat", certPath]),
			docker(["exec", names.proxy, "cat", keyPath]),
		]);
		const boundary = `----T332${randomBytes(12).toString("hex")}`;
		const response = await fetchImpl(
			`${origin}/api/nginx/certificates/${certificateId}/upload`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": `multipart/form-data; boundary=${boundary}`,
				},
				body: multipart(boundary, [
					{ name: "certificate", filename: "certificate.pem", contents: cert.stdout },
					{ name: "certificate_key", filename: "key.pem", contents: key.stdout },
				]),
			},
		);
		if (!response.ok) throw new Error("NPM refused the synthetic certificate");
	} finally {
		await docker(["exec", names.proxy, "rm", "--force", certPath, keyPath]).catch(
			() => undefined,
		);
	}
	return { accessListId, certificateId };
}

export async function cleanup(
	docker: Docker,
	runId: string,
	candidates: CreatedResource[],
): Promise<CleanupEvidence[]> {
	const order: Record<ResourceKind, number> = { container: 0, volume: 1, network: 2 };
	const evidence: CleanupEvidence[] = [];
	for (const resource of [...candidates].sort(
		(a, b) => order[a.kind] - order[b.kind],
	)) {
		let current: Record<string, unknown> | undefined;
		try {
			current = await inspect(docker, resource.kind, resource.name);
			if (!current) {
				evidence.push({ ...resource, action: "absent", verifiedAbsent: true });
				continue;
			}
			const resourceLabels =
				resource.kind === "container"
					? asRecord(asRecord(current.Config).Labels)
					: asRecord(current.Labels);
			const expectedName = resource.kind === "container" ? `/${resource.name}` : resource.name;
			if (
				resourceLabels[RUN_LABEL] !== runId ||
				resourceLabels[TASK_LABEL] !== "T332" ||
				text(current.Name) !== expectedName ||
				(resource.id !== undefined && text(current.Id) !== resource.id)
			) {
				evidence.push({ ...resource, action: "refused", verifiedAbsent: false });
				continue;
			}
			const args =
				resource.kind === "container"
					? ["rm", "--force", resource.name]
					: [resource.kind, "rm", resource.name];
			await docker(args);
			const absent = (await inspect(docker, resource.kind, resource.name)) === undefined;
			evidence.push({
				...resource,
				action: absent ? "removed" : "error",
				verifiedAbsent: absent,
			});
		} catch {
			evidence.push({ ...resource, action: "error", verifiedAbsent: false });
		}
	}
	return evidence;
}

export async function runSmoke(docker: Docker = executeDocker): Promise<SmokeReport> {
	const runId = randomBytes(9).toString("hex");
	const names = createNames(runId);
	const dnsPassword = `t332-${randomBytes(24).toString("base64url")}`;
	const npmPassword = `t332-${randomBytes(24).toString("base64url")}`;
	const npmEmail = `admin@t332-${runId}.test`;
	const secrets = [dnsPassword, npmPassword];
	const report: SmokeReport = {
		task: "T332",
		runId,
		result: "failed",
		startedAt: new Date().toISOString(),
		images: [],
		resources: names,
		cleanup: [],
	};
	const candidates: CreatedResource[] = [];
	let creationStarted = false;
	try {
		if (process.env[OPT_IN_ENV] !== "1")
			throw new Error(`Set ${OPT_IN_ENV}=1 to run disposable Docker checks`);
		await preflight(docker, names);
		for (const reference of Object.values(PINNED_IMAGES))
			await docker(["pull", reference]);
		report.images = await imageEvidence(docker);
		creationStarted = true;
		for (const command of creationCommands(names, runId, {
			dnsPassword,
			npmEmail,
			npmPassword,
		})) {
			candidates.push(command.resource);
			const result = await docker(command.args);
			const id = result.stdout.trim();
			if (id && command.resource.kind !== "volume") command.resource.id = id;
		}
		const isolation = await verifyIsolation(
			docker,
			names,
			runId,
			report.images,
		);
		report.isolation = {
			network: {
				name: names.network,
				id: text(isolation.network.Id),
				driver: text(isolation.network.Driver),
				internal: isolation.network.Internal,
				attachedContainers: [names.dns, names.proxy],
				defaultNetwork: false,
			},
			containers: [
				{ name: names.dns, publishedPorts: [] },
				{ name: names.proxy, publishedPorts: [] },
			],
			volumes: [names.dnsVolume, names.proxyData, names.proxyCertificates],
			transport: "docker-exec-stdio-inside-internal-network",
			syntheticCredentials: true,
		};
		const dnsOrigin = `http://${isolation.dnsIp}:5380`;
		const proxyOrigin = `http://${isolation.proxyIp}:81`;
		const fetchImpl = createContainerFetch(docker, names.proxy, [
			dnsOrigin,
			proxyOrigin,
		]);
		const dnsToken = await waitFor("Technitium", () =>
			loginDns(fetchImpl, dnsOrigin, dnsPassword),
		);
		secrets.push(dnsToken);
		const npmToken = await waitFor("NGINX Proxy Manager", () =>
			loginNpm(fetchImpl, proxyOrigin, npmEmail, npmPassword),
		);
		secrets.push(npmToken);
		const createdZone = asRecord(
			await requestJson(fetchImpl, dnsOrigin, "/api/zones/create", {
				method: "POST",
				token: dnsToken,
				body: new URLSearchParams({
					zone: `t332-${runId}.test`,
					type: "Primary",
				}).toString(),
			}),
		);
		if (createdZone.status !== "ok")
			throw new Error("Technitium refused the disposable zone");
		const zone = `t332-${runId}.test`;
		const fqdn = `app.${zone}`;
		const { accessListId, certificateId } = await setupNpm(
			docker,
			fetchImpl,
			names,
			proxyOrigin,
			npmToken,
			fqdn,
			isolation.subnet,
		);
		const spec: RouteSpec = {
			zone,
			fqdn,
			recordIp: isolation.proxyIp,
			upstream: { ip: isolation.dnsIp, port: 5380, scheme: "http" },
			dns: { driver: "technitium", baseUrl: dnsOrigin, token: dnsToken },
			proxy: {
				config: {
					driver: "npm",
					baseUrl: proxyOrigin,
					identity: npmEmail,
					token: npmPassword,
				},
				accessListId,
				certificateId,
			},
		};
		const before = await inspectRouteProviders(spec, fetchImpl);
		if (before.dns !== "create" || before.proxy !== "create")
			throw new Error("Disposable providers were not empty before apply");
		const steps: { name: string; status: string; resourceId?: string }[] = [];
		const outcome = await applyRouteProviders(
			spec,
			before,
			(name, status, resourceId) => steps.push({ name, status, resourceId }),
			fetchImpl,
		);
		const after = await inspectRouteProviders(spec, fetchImpl);
		report.adapters = {
			technitium: {
				readList: before.dns,
				create: steps.some(
					(step) => step.name === "dns" && step.status === "succeeded",
				),
				readBack: after.dns,
				fingerprint: after.fingerprint,
			},
			npm: {
				readList: before.proxy,
				create: steps.some(
					(step) => step.name === "proxy" && step.status === "succeeded",
				),
				readBack: after.proxy,
			},
			apply: outcome.status,
			steps,
		};
		if (outcome.status !== "succeeded" || after.dns !== "matching" || after.proxy !== "matching")
			throw new Error(`Adapter verification ended ${outcome.status}`);
		report.result = "passed";
	} catch (error) {
		report.result = creationStarted ? "failed" : "refused";
		report.error = sanitizeMessage(error, secrets);
	} finally {
		if (creationStarted) {
			report.cleanup = await cleanup(docker, runId, candidates);
			if (report.cleanup.some((item) => !item.verifiedAbsent)) {
				report.result = "failed";
				report.error = [report.error, "Cleanup did not prove every resource absent"]
					.filter(Boolean)
					.join("; ");
			}
		}
		report.finishedAt = new Date().toISOString();
	}
	return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const report = await runSmoke();
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	if (report.result !== "passed") process.exitCode = 1;
}
