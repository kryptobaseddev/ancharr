import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { LeadConnection } from "#/lib/discovery/seeds";
import type { Candidate, DiscoveryScope } from "#/lib/discovery/types";
import { seedApprovedRanges, stubAuth } from "#/lib/test-auth";
import {
	acceptCertificate,
	acceptTrustedCertificate,
	connectionTarget,
	namedOrigin,
	type OriginPin,
} from "./named-origin";
import {
	CERTIFICATE_CHANGED,
	connectionOrigin,
	connectionRequest,
	directHttpFetch,
	peerKeySha256,
	pinnedFetch,
	type Reach,
	trustedPinnedFetch,
} from "./pinned-fetch.server";
import { isReachable, validateProviderOrigin } from "./provider-fetch.server";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const now = new Date("2026-12-24T08:00:00Z");
const key = "ab".repeat(32);
const scope: DiscoveryScope = {
	ranges: [
		{ cidr: "10.20.0.0/24", kind: "lan", confirmedAt: now.toISOString() },
	],
	excluded: [],
};
const candidate = (rest: Partial<Candidate> = {}): Candidate => ({
	id: "c1",
	ip: "10.20.0.5",
	port: 443,
	driver: "radarr",
	service: "radarr",
	name: "Radarr",
	confidence: 0.9,
	evidence: [],
	needsCredential: true,
	scheme: "https",
	hostHeader: "radarr.home.lan",
	tlsKeySha256: key,
	...rest,
});
const npm = (detail: string, name = "radarr.home.lan"): LeadConnection => ({
	id: "npm-1",
	driver: "npm",
	baseUrl: "http://10.20.0.5:81",
	reading: {
		ok: true,
		checkedAt: now.toISOString(),
		detail: "",
		items: [{ id: "proxy:1", name, kind: "route", status: "online", detail }],
	},
});
const target = (
	found: Candidate,
	candidates: Candidate[] = [],
	connections: LeadConnection[] = [],
	within = scope,
) => connectionTarget(found, { candidates, connections, scope: within, now });

it("prefers the upstream address only when discovery saw the same service there", () => {
	const direct = candidate({
		id: "c2",
		ip: "10.20.0.30",
		port: 7878,
		scheme: "http",
		hostHeader: undefined,
	});
	const proxy = npm("http://10.20.0.30:7878");
	expect(target(candidate(), [direct], [proxy])).toEqual({
		kind: "address",
		baseUrl: "http://10.20.0.30:7878",
		candidateId: "c2",
	});
	const pinned = { kind: "named", baseUrl: "https://radarr.home.lan" };
	expect(target(candidate(), [], [proxy])).toMatchObject(pinned);
	expect(
		target(candidate(), [{ ...direct, driver: "sonarr" }], [proxy]),
	).toMatchObject(pinned);
	expect(
		target(
			candidate(),
			[direct],
			[npm("http://10.20.0.30:7878", "x.home.lan")],
		),
	).toMatchObject(pinned);
});

it("chooses an instance only from the proxy that answered, on its own Docker host", () => {
	const direct = (ip: string) =>
		candidate({
			id: ip,
			ip,
			port: 7878,
			scheme: "http",
			hostHeader: undefined,
		});
	const docker = (ip: string): LeadConnection => ({
		id: `docker-${ip}`,
		driver: "docker",
		baseUrl: `http://${ip}:2380`,
		reading: {
			ok: true,
			checkedAt: now.toISOString(),
			detail: "",
			items: [
				{
					id: "container:radarr",
					name: "radarr",
					kind: "container",
					status: "running",
					labels: { addresses: "172.17.0.2", ports: "7878:7878" },
				},
			],
		},
	});
	const both = [direct("10.20.0.7"), direct("10.20.0.5")];
	for (const upstream of ["http://172.17.0.2:7878", "http://radarr:7878"]) {
		expect(
			target(candidate(), both, [
				docker("10.20.0.7"),
				docker("10.20.0.5"),
				npm(upstream),
			]),
		).toMatchObject({ kind: "address", candidateId: "10.20.0.5" });
		expect(
			target(candidate(), both, [docker("10.20.0.7"), npm(upstream)]),
		).toMatchObject({ kind: "named" });
	}
	// Another proxy's route for the same name says nothing about this one.
	expect(
		target(candidate({ ip: "10.20.0.6" }), both, [
			npm("http://10.20.0.7:7878"),
		]),
	).toMatchObject({ kind: "named" });
});

it("pins an HTTPS service at a bare address to its certificate key", () => {
	const bare = candidate({ hostHeader: undefined, port: 9443 });
	expect(target(bare)).toEqual({
		kind: "address",
		baseUrl: "https://10.20.0.5:9443",
		candidateId: "c1",
		pin: {
			address: "10.20.0.5",
			tlsKeySha256: key,
			pinnedAt: now.toISOString(),
		},
	});
	expect(target({ ...bare, tlsKeySha256: undefined })).toMatchObject({
		kind: "refused",
	});
	const pin = { address: "10.20.0.5", tlsKeySha256: key, pinnedAt: "" };
	expect(connectionOrigin("radarr", "https://10.20.0.5:9443", pin)).toBe(
		"https://10.20.0.5:9443",
	);
	expect(() =>
		connectionOrigin("radarr", "https://10.20.0.6:9443", pin),
	).toThrow();
});

it("pins a name to the scanned address, range and key, and refuses anything unconfirmed", () => {
	expect(target(candidate())).toEqual({
		kind: "named",
		baseUrl: "https://radarr.home.lan",
		candidateId: "c1",
		pin: {
			address: "10.20.0.5",
			tlsKeySha256: key,
			pinnedAt: now.toISOString(),
		},
	});
	for (const bad of [
		candidate({ ip: "203.0.113.10" }),
		candidate({ ip: "10.21.0.5" }),
		candidate({ tlsKeySha256: undefined }),
		candidate({ driver: null }),
		candidate({ hostHeader: "radarr" }),
		candidate({ driver: "docker", port: 2375, hostHeader: undefined }),
	])
		expect(target(bad)).toMatchObject({ kind: "refused" });
	const unconfirmed = {
		...scope,
		ranges: [{ ...scope.ranges[0], confirmedAt: "" }],
	};
	expect(target(candidate(), [], [], unconfirmed)).toMatchObject({
		kind: "refused",
	});
	expect(
		target(candidate(), [], [], { ...scope, excluded: ["10.20.0.5/32"] }),
	).toMatchObject({ kind: "refused" });
});

it("keeps refusing names for every caller that has no pin", () => {
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: key,
		pinnedAt: now.toISOString(),
	};
	const url = "https://radarr.home.lan";
	expect(() => validateProviderOrigin("radarr", url)).toThrow(/RFC 1918/);
	expect(() => connectionOrigin("radarr", url)).toThrow(/RFC 1918/);
	expect(connectionOrigin("radarr", `${url}/`, pin)).toBe(url);
	for (const bad of [
		{ ...pin, address: "203.0.113.10" },
		{ ...pin, address: "127.0.0.1" },
		{ ...pin, tlsKeySha256: undefined },
	])
		expect(() => connectionOrigin("radarr", url, bad)).toThrow();
	expect(() =>
		connectionOrigin("tailscale", "https://api.tailscale.com", pin),
	).toThrow();
	expect(() =>
		connectionOrigin("docker", "http://docker.home.lan:2375", pin),
	).toThrow(/blocked/);
	for (const bad of [
		"https://user:pw@radarr.home.lan",
		"https://radarr.home.lan/path",
		"https://radarr.home.lan?x=1",
		"https://10.20.0.5",
		"https://0x0a140005",
		"https://localhost",
		"ftp://radarr.home.lan",
		"https://[::1]",
	])
		expect(namedOrigin(bad)).toBeNull();
});

/** A throwaway self-signed certificate; nothing secret is kept in the repository. */
function certificate(curve: boolean) {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-pin-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const algorithm = curve
		? ["ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"]
		: ["rsa:2048"];
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			...algorithm,
			"-nodes",
			"-keyout",
			join(dir, "key.pem"),
			"-out",
			join(dir, "cert.pem"),
			"-subj",
			"/CN=radarr.home.lan",
			"-days",
			"2",
		],
		{ stdio: "ignore" },
	);
	return {
		key: readFileSync(join(dir, "key.pem")),
		cert: readFileSync(join(dir, "cert.pem")),
	};
}

/** A throwaway authority, trusted only through Reach, that issues dated server certificates. */
function authority() {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-ca-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = (name: string) => join(dir, name);
	const openssl = (...args: string[]) =>
		execFileSync("openssl", args, { stdio: "ignore" });
	writeFileSync(path("index.txt"), "");
	writeFileSync(path("serial"), "1000\n");
	const config = (name: string, ip?: string) => {
		writeFileSync(
			path("ca.cnf"),
			`[req]
distinguished_name=dn
x509_extensions=root
prompt=no
[dn]
CN=Synthetic root
[root]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign
subjectKeyIdentifier=hash
[ca]
default_ca=issue
[issue]
database=${path("index.txt")}
serial=${path("serial")}
new_certs_dir=${dir}
certificate=${path("ca.pem")}
private_key=${path("ca.key")}
default_md=sha256
policy=policy
x509_extensions=leaf
unique_subject=no
[policy]
commonName=supplied
[leaf]
basicConstraints=CA:FALSE
subjectAltName=${ip ? `IP:${ip}` : `DNS:${name}`}
`,
		);
		return ["-config", path("ca.cnf")];
	};
	const newKey = (name: string) => [
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		path(name),
	];
	openssl(
		"req",
		"-x509",
		...config("unused"),
		...newKey("ca.key"),
		"-out",
		path("ca.pem"),
		"-days",
		"3650",
	);
	let count = 0;
	return {
		ca: readFileSync(path("ca.pem")),
		/** reuse signs the previous certificate's key again. */
		issue(
			options: {
				name?: string;
				ip?: string;
				expired?: boolean;
				later?: boolean;
				reuse?: boolean;
			} = {},
		) {
			const settings = config(options.name ?? "radarr.home.lan", options.ip);
			if (!options.reuse) count++;
			const [leafKey, csr, cert] = ["key", "csr", "pem"].map((ext) =>
				path(`leaf${count}.${ext}`),
			);
			if (!options.reuse)
				openssl(
					"req",
					"-new",
					...settings,
					...newKey(`leaf${count}.key`),
					"-subj",
					"/CN=leaf",
					"-out",
					csr,
				);
			openssl(
				"ca",
				"-batch",
				"-notext",
				...settings,
				"-startdate",
				"200101000000Z",
				"-enddate",
				options.expired
					? "200201000000Z"
					: options.later
						? "20501231000000Z"
						: "491231000000Z",
				"-in",
				csr,
				"-out",
				cert,
			);
			return { key: readFileSync(leafKey), cert: readFileSync(cert) };
		},
	};
}

async function listen(server: Server): Promise<number> {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	onTestFinished(() => void server.close());
	return (server.address() as AddressInfo).port;
}

/** Records where the hub wanted to connect, then lands on the local test server. */
function localReach(port: number) {
	const dialled: string[] = [];
	const reach: Reach = (address, wanted) => {
		dialled.push(`${address}:${wanted}`);
		return { host: "127.0.0.1", port };
	};
	return { reach, dialled };
}

async function keyOf(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = tls.connect(
			{ host: "127.0.0.1", port, rejectUnauthorized: false },
			() => {
				resolve(peerKeySha256(socket) ?? "");
				socket.destroy();
			},
		);
		socket.once("error", reject);
	});
}

it.each([
	false,
	true,
])("sends the name as Host and SNI to the pinned address and stops on a changed certificate (EC: %s)", async (curve) => {
	const seen: { host?: string; sni?: string | false | null; key?: unknown }[] =
		[];
	const server = https.createServer(certificate(curve), (req, res) => {
		seen.push({
			host: req.headers.host,
			sni: (req.socket as tls.TLSSocket).servername,
			key: req.headers["x-api-key"],
		});
		res.end(JSON.stringify({ ok: true }));
	});
	const port = await listen(server);
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: await keyOf(port),
		pinnedAt: now.toISOString(),
	};
	const origin = "https://radarr.home.lan";
	const { reach, dialled } = localReach(port);
	// A rebound name: any lookup now would answer with a public address.
	const lookup = vi.spyOn(dns, "lookup");
	const request = connectionRequest("radarr", origin, pin, {
		fetchImpl: pinnedFetch(origin, pin, reach),
	});
	const headers = { "X-Api-Key": "synthetic-key" };
	for (let i = 0; i < 2; i++)
		expect(await request("/api/v3/health", { headers })).toEqual({ ok: true });
	expect(dialled).toEqual(["10.20.0.5:443", "10.20.0.5:443"]);
	expect(lookup.mock.calls.map(([host]) => host)).not.toContain(
		"radarr.home.lan",
	);
	expect(seen[1]).toEqual({
		host: "radarr.home.lan",
		sni: "radarr.home.lan",
		key: "synthetic-key",
	});

	const changed = { ...pin, tlsKeySha256: key };
	const refused = connectionRequest("radarr", origin, changed, {
		fetchImpl: pinnedFetch(origin, changed, reach),
	});
	await expect(refused("/api/v3/health", { headers })).rejects.toThrow(
		/certificate at this address changed/,
	);
	expect(seen).toHaveLength(2);
});

it("applies the certificate rule to every combination of key, validity and history", () => {
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: key,
		pinnedAt: now.toISOString(),
	};
	const trusted: OriginPin = { ...pin, trusted: true };
	const other = "cd".repeat(32);
	const renewed = { ...trusted, tlsKeySha256: other };
	const accept = (from: OriginPin, keySha256: string | null, valid: boolean) =>
		acceptCertificate(from, {
			keySha256,
			problem: valid ? null : "expired",
			expiresAt: null,
		});
	expect(accept(pin, key, false)).toBe(pin);
	expect(accept(pin, other, false)).toBeNull();
	expect(accept(pin, key, true)).toEqual(trusted);
	expect(accept(pin, other, true)).toEqual(renewed);
	expect(accept(trusted, key, true)).toBe(trusted);
	expect(accept(trusted, other, true)).toEqual(renewed);
	// The key that last validated proves the same device; another key does not.
	const lapsed: OriginPin = { ...trusted, invalid: "expired" };
	expect(accept(trusted, key, false)).toEqual(lapsed);
	expect(accept(lapsed, key, false)).toBe(lapsed);
	expect(accept(lapsed, other, false)).toBeNull();
	expect(accept(lapsed, key, true)).toEqual(trusted);
	expect(accept(trusted, other, false)).toBeNull();
	expect(accept(pin, null, true)).toBeNull();

	// A later end date under a valid certificate is a renewal; a first date is not.
	const ends = (from: OriginPin, expiresAt: string, valid = true) =>
		acceptCertificate(from, {
			keySha256: key,
			problem: valid ? null : "expired",
			expiresAt,
		}) as OriginPin;
	const first = ends(pin, "2027-01-01T00:00:00.000Z");
	expect(first).toEqual({ ...trusted, expiresAt: "2027-01-01T00:00:00.000Z" });
	expect(ends(first, "2027-01-01T00:00:00.000Z")).toBe(first);
	expect(ends(first, "2027-03-01T00:00:00.000Z")).toMatchObject({
		renewed: true,
		expiresAt: "2027-03-01T00:00:00.000Z",
	});
	const own = ends(pin, "2027-01-01T00:00:00.000Z", false);
	expect(ends(own, "2028-01-01T00:00:00.000Z", false).renewed).toBeUndefined();
	// A certificate that lapsed first did not renew by itself.
	const late = ends(first, "2027-01-01T00:00:00.000Z", false);
	expect(ends(late, "2027-03-01T00:00:00.000Z").renewed).toBeUndefined();
	const works = ends(first, "2027-03-01T00:00:00.000Z");
	expect(
		ends(works, "2027-03-01T00:00:00.000Z", false).renewed,
	).toBeUndefined();
});

it("requires a trusted certificate with the pinned key for a privileged admin endpoint", () => {
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: key,
		exact: true,
		pinnedAt: now.toISOString(),
	};
	const seen = (
		keySha256: string | null,
		problem: null | "authority" | "expired" | "name",
	) => ({
		keySha256,
		problem,
		expiresAt: null,
	});
	expect(acceptTrustedCertificate(pin, seen(key, null))).toBe(true);
	for (const certificate of [
		seen(key, "authority"),
		seen(key, "expired"),
		seen(key, "name"),
		seen("cd".repeat(32), null),
		seen(null, null),
	])
		expect(acceptTrustedCertificate(pin, certificate)).toBe(false);
});

it("sends an admin token only after strict CA and pinned-key checks", async () => {
	const ca = authority();
	const lab = await swappable(ca.issue(), ca.ca);
	const request = trustedPinnedFetch(
		"https://radarr.home.lan",
		lab.pin,
		lab.reach,
	);
	const call = () =>
		request("https://radarr.home.lan/config/apps", {
			headers: { authorization: "Bearer synthetic-admin-token" },
		});
	expect((await call()).ok).toBe(true);
	expect(lab.received).toEqual(["Bearer synthetic-admin-token"]);

	// The same key cannot make an expired certificate acceptable.
	lab.server.setSecureContext(ca.issue({ expired: true, reuse: true }));
	await expect(call()).rejects.toThrow();
	// A valid certificate with another key is not the endpoint the owner pinned.
	lab.server.setSecureContext(ca.issue({ later: true }));
	await expect(call()).rejects.toThrow(/certificate at this address changed/);
	expect(lab.received).toEqual(["Bearer synthetic-admin-token"]);
});

it("accepts a trusted pinned key with an IPv4 SAN for an admin request", async () => {
	const ca = authority();
	const lab = await swappable(ca.issue({ ip: "10.20.0.5" }), ca.ca);
	const request = trustedPinnedFetch("https://10.20.0.5", lab.pin, lab.reach);
	const response = await request("https://10.20.0.5/config/apps", {
		headers: { authorization: "Bearer synthetic-admin-token" },
	});
	expect(response.ok).toBe(true);
	expect(lab.received).toEqual(["Bearer synthetic-admin-token"]);
});

/** One server whose certificate can be swapped, and a hub that trusts the test authority. */
async function swappable(first: { key: Buffer; cert: Buffer }, ca: Buffer) {
	const received: (string | string[] | undefined)[] = [];
	const server = https.createServer(first, (req, res) => {
		received.push(req.headers["x-api-key"] ?? req.headers.authorization);
		res.end("{}");
	});
	const port = await listen(server);
	const reach: Reach = () => ({ host: "127.0.0.1", port, ca });
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: await keyOf(port),
		pinnedAt: now.toISOString(),
	};
	return { server, port, received, reach, pin };
}

it("takes only the certificate the key card showed on the first request, a valid one included", () => {
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: "ab".repeat(32),
		exact: true,
		pinnedAt: "2026-12-24T08:00:00.000Z",
	};
	const seen = (keySha256: string, problem: null | "authority" = null) => ({
		keySha256,
		problem,
		expiresAt: "2027-03-01T00:00:00.000Z",
	});
	const other = "cd".repeat(32);
	expect(acceptCertificate(pin, seen(other))).toBeNull();
	// The shown one answers: from here on the usual renewal rule holds.
	const next = acceptCertificate(pin, seen("ab".repeat(32)));
	expect(next).toMatchObject({ trusted: true, pinnedAt: pin.pinnedAt });
	expect(next).not.toHaveProperty("exact");
	expect(acceptCertificate(next as OriginPin, seen(other))).toMatchObject({
		tlsKeySha256: other,
	});
	const own = acceptCertificate(pin, seen("ab".repeat(32), "authority"));
	expect(own).not.toBeNull();
	expect(own).not.toHaveProperty("exact");
});

it("keeps a self-signed, expired or misnamed certificate only while its key is the recorded one", async () => {
	const ca = authority();
	for (const [first, second] of [
		[certificate(false), certificate(false)],
		[ca.issue({ expired: true }), ca.issue({ expired: true })],
		[ca.issue({ name: "x.home.lan" }), ca.issue({ name: "x.home.lan" })],
	]) {
		const lab = await swappable(first, ca.ca);
		// The override that switches Node's own checks off must change nothing here.
		vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
		const remembered: OriginPin[] = [];
		const request = connectionRequest(
			"radarr",
			"https://radarr.home.lan",
			lab.pin,
			{ reach: lab.reach, remember: (next) => remembered.push(next) },
		);
		const headers = { "X-Api-Key": "synthetic-key" };
		await request("/a", { headers });
		lab.server.setSecureContext(second);
		await expect(request("/a", { headers })).rejects.toThrow(
			CERTIFICATE_CHANGED,
		);
		expect(lab.received).toEqual(["synthetic-key"]);
		expect(remembered.map((p) => [p.tlsKeySha256, p.trusted])).toEqual([
			[lab.pin.tlsKeySha256, undefined],
		]);
	}
}, 20_000);

it("trusts an authority the operator adds with NODE_EXTRA_CA_CERTS, and ignores NODE_TLS_REJECT_UNAUTHORIZED", async () => {
	const own = authority();
	const lab = await swappable(own.issue(), own.ca);
	// Another recorded key, so only a certificate that validates can pass.
	const pin = { ...lab.pin, tlsKeySha256: key };
	const remembered: OriginPin[] = [];
	const call = () =>
		connectionRequest("radarr", "https://radarr.home.lan", pin, {
			reach: () => ({ host: "127.0.0.1", port: lab.port }),
			remember: (next) => remembered.push(next),
		})("/a");
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
	await expect(call()).rejects.toThrow(CERTIFICATE_CHANGED);
	expect(lab.received).toHaveLength(0);

	// Node reads the variable only when it starts, so a new process shows what it adds to the
	// default list, and the same list is then set here for the connection to use.
	const dir = mkdtempSync(join(tmpdir(), "ancharr-extra-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "root.pem"), own.ca);
	const listed = execFileSync(
		process.execPath,
		[
			"-e",
			"process.stdout.write(JSON.stringify(require('node:tls').getCACertificates('default')))",
		],
		{
			env: { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, "root.pem") },
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	const before = tls.getCACertificates("default");
	onTestFinished(() => tls.setDefaultCACertificates(before));
	const extended: string[] = JSON.parse(listed.toString());
	expect(extended.length).toBe(before.length + 1);
	tls.setDefaultCACertificates(extended);
	expect(await call()).toEqual({});
	expect(remembered).toMatchObject([
		{ trusted: true, tlsKeySha256: lab.pin.tlsKeySha256 },
	]);
}, 20_000);

it("sends nothing when an updated pin cannot be stored", async () => {
	const ca = authority();
	const lab = await swappable(ca.issue(), ca.ca);
	const request = connectionRequest(
		"radarr",
		"https://radarr.home.lan",
		lab.pin,
		{
			reach: lab.reach,
			remember: () => {
				throw new Error("disk full");
			},
		},
	);
	await expect(request("/a")).rejects.toThrow();
	expect(lab.received).toEqual([]);
});

it("does not take a server that accepts and never replies for a device that is gone", async () => {
	const { approve } = await database();
	let connections = 0;
	const server = net.createServer(() => {
		connections++;
	});
	const port = await listen(server as unknown as Server);
	const pin: OriginPin = { address: "10.20.0.5", pinnedAt: now.toISOString() };
	const { reach, dialled } = localReach(port);
	const lookup = vi.spyOn(dns, "lookup");
	const ask = (signal?: AbortSignal) =>
		connectionRequest("radarr", "http://radarr.home.lan:8080", pin, { reach })(
			"/",
			{ signal },
		);
	await expect(ask()).rejects.toMatchObject({ status: 504, noAnswer: false });
	// The second one is the bare connection, to the pinned address and without a name.
	await vi.waitFor(() => expect(connections).toBe(2));
	expect(dialled).toEqual(["10.20.0.5:8080", "10.20.0.5:8080"]);
	expect(lookup.mock.calls.map(([name]) => name)).not.toContain(
		"radarr.home.lan",
	);
	// The caller gave up: no second connection.
	await expect(ask(AbortSignal.timeout(50))).rejects.toMatchObject({
		noAnswer: false,
	});
	// Long enough for the server to notice one.
	const settled = () => new Promise((resolve) => setTimeout(resolve, 100));
	await settled();
	expect(connections).toBe(3);
	// The owner takes the address out while the request waits: no second connection either.
	const waiting = ask();
	await vi.waitFor(() => expect(connections).toBe(4));
	approve([]);
	await expect(waiting).rejects.toMatchObject({ noAnswer: false });
	await settled();
	expect(connections).toBe(4);
	approve(["10.20.0.0/24"]);
	const { neverContact, liftException } = await import(
		"#/lib/discovery/approved-scope.server"
	);
	const { testProof } = await import("#/lib/test-auth");
	const refused = ask();
	await vi.waitFor(() => expect(connections).toBe(5));
	neverContact("10.20.0.5", await testProof("ranges", "u-admin"));
	await expect(refused).rejects.toMatchObject({ noAnswer: false });
	await settled();
	expect(connections).toBe(5);
	liftException("10.20.0.5/32", await testProof("ranges", "u-admin"));
	// Nothing listens there, but the device says so.
	vi.spyOn(net, "connect").mockImplementation(() => {
		const socket = new net.Socket();
		setImmediate(() =>
			socket.emit("error", Object.assign(new Error(), { code: refusal })),
		);
		return socket;
	});
	let refusal = "ECONNREFUSED";
	expect(await isReachable("10.20.0.5", 1)).toBe(true);
	refusal = "EHOSTUNREACH";
	expect(await isReachable("10.20.0.5", 1)).toBe(false);
	vi.spyOn(net, "connect").mockImplementation(() => new net.Socket());
	expect(await isReachable("10.20.0.5", 1, undefined, 10)).toBe(false);
}, 30_000);

it("refuses redirects, other origins, large replies and silent servers", async () => {
	const server = http.createServer((req, res) => {
		if (req.url === "/redirect")
			res.writeHead(302, { location: "http://203.0.113.10/" }).end();
		else if (req.url === "/big") res.end(`"${"x".repeat(1024 * 1024 + 1)}"`);
		else if (req.url === "/empty") res.writeHead(204, { "x-kept": "1" }).end();
		else if (req.url !== "/silent") res.end("{}");
	});
	const port = await listen(server);
	onTestFinished(() => server.closeAllConnections());
	const origin = "http://radarr.home.lan:8080";
	const pin: OriginPin = {
		address: "10.20.0.5",
		pinnedAt: now.toISOString(),
	};
	const { reach, dialled } = localReach(port);
	const fetchImpl = pinnedFetch(origin, pin, reach);
	const request = connectionRequest("radarr", origin, pin, { fetchImpl });
	await expect(request("/redirect")).rejects.toThrow("redirect rejected");
	await expect(request("/big")).rejects.toThrow("too large");
	expect(await request("/empty")).toBeNull();
	expect((await fetchImpl(`${origin}/empty`)).headers.get("x-kept")).toBe("1");
	await expect(
		request("/silent", { signal: AbortSignal.timeout(50) }),
	).rejects.toThrow();
	expect(new Set(dialled)).toEqual(new Set(["10.20.0.5:8080"]));
	const before = dialled.length;
	await expect(fetchImpl("http://other.home.lan:8080/")).rejects.toThrow(
		/escaped/,
	);
	await expect(
		pinnedFetch(origin, { ...pin, address: "203.0.113.10" }, reach)(origin),
	).rejects.toThrow();
	expect(dialled).toHaveLength(before);
});

async function database() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-pin-db-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { providers } = await import("#/db/schema");
	const approve = (cidrs: string[]) => seedApprovedRanges(sqlite, cidrs);
	approve(["10.20.0.0/24"]);
	const registry = await import("./registry.server");
	const stored = () => {
		const row = db.select().from(providers).get();
		return registry.parseStoredConfig(row?.configJson ?? "");
	};
	return { db, providers, registry, stored, approve };
}

it("follows a valid renewal silently, and after that keeps only the same key when it stops validating", async () => {
	const { registry, stored } = await database();
	const ca = authority();
	const lab = await swappable(ca.issue(), ca.ca);
	const save = {
		action: "save" as const,
		driver: "radarr" as const,
		name: "Radarr",
		baseUrl: "https://radarr.home.lan",
	};
	const { provider } = registry.saveProvider(
		{ ...save, token: "synthetic-key" },
		"hub-ai",
		lab.pin,
	);
	const check = async () => {
		const { reading } = await registry.pollProvider(provider.id, {
			reach: lab.reach,
			readMedia: async (config, request) => {
				await request("/a", { headers: { "X-Api-Key": config.token ?? "" } });
				return [];
			},
		});
		return reading.ok ? "ok" : reading.detail;
	};
	expect(await check()).toBe("ok");
	expect(stored().pin).toEqual({
		...lab.pin,
		trusted: true,
		expiresAt: "2049-12-31T00:00:00.000Z",
	});
	expect(stored().reading?.certificate).toEqual({
		expiresAt: "2049-12-31T00:00:00.000Z",
	});

	// Renewed with a new key: accepted, and the new key is the recorded one.
	const print = registry.connectionPrint(provider.id);
	lab.server.setSecureContext(ca.issue({ later: true }));
	expect(await check()).toBe("ok");
	const renewed = {
		...lab.pin,
		trusted: true,
		renewed: true,
		expiresAt: "2050-12-31T00:00:00.000Z",
		tlsKeySha256: await keyOf(lab.port),
	};
	expect(stored().reading?.certificate).toEqual({
		expiresAt: "2050-12-31T00:00:00.000Z",
		renewed: true,
	});
	expect(renewed.tlsKeySha256).not.toBe(lab.pin.tlsKeySha256);
	expect(stored().pin).toEqual(renewed);
	// Ancharr's own update: undo still knows the connection as the one setup saved.
	expect(registry.connectionPrint(provider.id)).toBe(print);
	expect(lab.received).toHaveLength(2);

	// Expired, or for another name, with the very same key: the same device, reported.
	lab.server.setSecureContext(ca.issue({ expired: true, reuse: true }));
	expect(await keyOf(lab.port)).toBe(renewed.tlsKeySha256);
	expect(await check()).toBe("ok");
	expect(stored().reading?.certificate).toEqual({
		expiresAt: "2020-02-01T00:00:00.000Z",
		invalid: "expired",
	});
	lab.server.setSecureContext(
		ca.issue({ name: "x.home.lan", later: true, reuse: true }),
	);
	expect(await check()).toBe("ok");
	expect(stored().reading?.certificate?.invalid).toBe("name");
	expect(lab.received).toHaveLength(4);

	// Another key that does not validate is a changed device, and says nothing new.
	const before = stored().pin;
	for (const other of [certificate(false), ca.issue({ expired: true })]) {
		lab.server.setSecureContext(other);
		expect(await check()).toBe(CERTIFICATE_CHANGED);
	}
	expect(lab.received).toHaveLength(4);
	expect(stored().pin).toEqual(before);
	// Valid again, with a new key: accepted, and nothing is left to report.
	lab.server.setSecureContext(ca.issue({ later: true }));
	expect(await check()).toBe("ok");
	expect(stored().reading?.certificate?.invalid).toBeUndefined();
	const last = stored().pin as OriginPin;
	expect(last.trusted).toBe(true);
	lab.server.setSecureContext(certificate(false));

	// Saving the same address and key again does not forget that it once validated.
	const { trusted: _trusted, ...scanned } = last;
	registry.saveProvider({ ...save, id: provider.id }, "hub-ai", scanned);
	expect(stored().pin).toEqual(last);
	// The owner confirms the new certificate by entering the key again.
	const confirmed = { ...lab.pin, tlsKeySha256: await keyOf(lab.port) };
	expect(() =>
		registry.saveProvider({ ...save, id: provider.id }, "hub-ai", confirmed),
	).toThrow(CERTIFICATE_CHANGED);
	registry.saveProvider(
		{ ...save, id: provider.id, token: "synthetic-key" },
		"hub-ai",
		confirmed,
	);
	expect(await check()).toBe("ok");
	expect(stored().pin).toMatchObject(confirmed);
	expect(stored().pin?.trusted).toBeUndefined();
}, 20_000);

it("tells the assistant what to do about a changed certificate, and sends the key to no other", async () => {
	const { db, registry, stored } = await database();
	const lab = await swappable(certificate(false), authority().ca);
	const { provider } = registry.saveProvider(
		{
			action: "save",
			driver: "radarr",
			name: "Radarr",
			baseUrl: "https://radarr.home.lan",
			token: "synthetic-key",
		},
		"hub-ai",
		lab.pin,
	);
	const poll = registry.pollProvider;
	vi.spyOn(registry, "pollProvider").mockImplementation((id, _deps, ...rest) =>
		poll(
			id,
			{
				reach: lab.reach,
				readMedia: async (config, request) => {
					await request("/a", { headers: { "X-Api-Key": config.token ?? "" } });
					return [];
				},
			},
			...rest,
		),
	);
	const { hubActions } = await import("#/lib/mcp/hub-actions.server");
	const check = () =>
		hubActions
			.find(({ name }) => name === "connection_check")
			?.read?.({ id: provider.id }, "hub-ai");
	const fine = await check();
	expect(fine).toMatchObject({ ok: true });
	expect(fine).not.toHaveProperty("next");
	const { pin, credentialsEnc } = stored();
	lab.server.setSecureContext(certificate(false));
	expect(await check()).toMatchObject({
		ok: false,
		detail: CERTIFICATE_CHANGED,
		next: expect.stringMatching(/remove this connection .* run setup/),
	});
	expect(lab.received).toEqual(["synthetic-key"]);
	expect(stored()).toMatchObject({ pin, credentialsEnc });
	const { auditLog } = await import("#/db/schema");
	expect(db.select().from(auditLog).all().at(-1)).toMatchObject({
		actor: "hub-ai",
		action: "provider.poll",
		outcome: "error",
		target: provider.id,
	});
}, 20_000);

it("opens a credential only for the origin, address and key it was sealed to, inside approved ranges", async () => {
	const { db, providers, registry, stored, approve } = await database();
	const save = {
		action: "save" as const,
		driver: "radarr" as const,
		name: "Radarr",
		token: "synthetic-key",
	};
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: key,
		pinnedAt: now.toISOString(),
	};
	const { provider } = registry.saveProvider(
		{ ...save, baseUrl: "https://radarr.home.lan" },
		"hub-ai",
		pin,
	);
	let sent = 0;
	const check = () =>
		registry.pollProvider(provider.id, {
			readMedia: async () => {
				sent++;
				return [];
			},
		});
	await check();
	expect(sent).toBe(1);
	const original = db.select().from(providers).get();
	if (!original) throw new Error("not saved");
	const tamper = (change: Partial<OriginPin>, baseUrl = original.baseUrl) =>
		db
			.update(providers)
			.set({
				baseUrl,
				configJson: JSON.stringify({
					...stored(),
					pin: { ...pin, ...change },
				}),
			})
			.run();
	for (const change of [
		() => tamper({ address: "10.20.0.6" }),
		() => tamper({ tlsKeySha256: "cd".repeat(32) }),
		() => tamper({}, "https://other.home.lan"),
	]) {
		change();
		await expect(check()).rejects.toThrow(/unreadable/);
		expect(() => registry.openSavedConnection(provider.id)).toThrow(
			/unreadable/,
		);
	}
	// The review's case: a stored pin that vouches for itself with a range of its own.
	tamper({ address: "10.1.2.3", range: "10.0.0.0/8" } as Partial<OriginPin>);
	const refused = {
		reading: {
			ok: false,
			detail: expect.stringMatching(/not in the approved/),
		},
	};
	expect(await check()).toMatchObject(refused);
	tamper({});
	await check();
	expect(sent).toBe(2);

	// The approved ranges are asked every time, not remembered in the pin.
	approve(["10.21.0.0/24"]);
	expect(await check()).toMatchObject(refused);
	expect(() => registry.openSavedConnection(provider.id)).toThrow(/approved/);
	expect(() =>
		registry.saveProvider(
			{ ...save, baseUrl: "https://radarr.home.lan" },
			"hub-ai",
			pin,
		),
	).toThrow(/approved/);
	expect(sent).toBe(2);

	// A connection saved by address keeps its sealing and needs no scan.
	const plain = registry.saveProvider({
		...save,
		baseUrl: "http://10.20.0.9:7878",
	}).provider;
	const row = db
		.select()
		.from(providers)
		.all()
		.find((p) => p.id === plain.id);
	const { openSecret } = await import("#/lib/secrets.server");
	const sealed = registry.parseStoredConfig(row?.configJson ?? "");
	expect(
		openSecret(sealed.credentialsEnc ?? "", `provider:${plain.id}`),
	).toContain("synthetic-key");
	expect(registry.openSavedConnection(plain.id).credentials.token).toBe(
		"synthetic-key",
	);
});

it("checks the key of an HTTPS service at a bare address before sending a credential", async () => {
	const { registry } = await database();
	const ca = authority();
	const lab = await swappable(certificate(false), ca.ca);
	const { provider } = registry.saveProvider(
		{
			action: "save",
			driver: "radarr",
			name: "Radarr",
			baseUrl: "https://10.20.0.5:9443",
			token: "synthetic-key",
		},
		"hub-ai",
		lab.pin,
	);
	expect(provider.address).toBe("10.20.0.5");
	expect(JSON.stringify(provider)).not.toContain(lab.pin.tlsKeySha256);
	const call = () => {
		const { request, credentials } = registry.openSavedConnection(provider.id, {
			reach: lab.reach,
		});
		return request("/a", { headers: { "X-Api-Key": credentials.token ?? "" } });
	};
	expect(await call()).toEqual({});
	lab.server.setSecureContext(certificate(false));
	await expect(call()).rejects.toThrow(CERTIFICATE_CHANGED);
	expect(lab.received).toEqual(["synthetic-key"]);
}, 20_000);

it("saves a name only with a pin and keeps that pin through checks, schedules and renames", async () => {
	const { db, providers, registry, stored } = await database();
	const pin: OriginPin = {
		address: "10.20.0.5",
		tlsKeySha256: key,
		pinnedAt: now.toISOString(),
	};
	const input = {
		action: "save" as const,
		driver: "radarr" as const,
		name: "Radarr",
		baseUrl: "https://radarr.home.lan",
		token: "synthetic-key",
	};
	expect(() => registry.saveProvider(input)).toThrow(/RFC 1918/);
	const { provider } = registry.saveProvider(input, "hub-ai", pin);
	expect(stored().pin).toEqual(pin);
	const { reading } = await registry.pollProvider(provider.id, {
		readMedia: async () => [],
	});
	expect(reading.ok).toBe(true);
	registry.recordScheduledResult(provider.id, "ok", now);
	expect(stored().pin).toEqual(pin);

	const { token: _token, ...rename } = input;
	registry.saveProvider({ ...rename, id: provider.id, name: "Movies" });
	expect(stored()).toMatchObject({ pin, credentialsEnc: expect.any(String) });
	// Another name has no pin of its own, and a new key needs the credential again.
	expect(() =>
		registry.saveProvider({
			...input,
			id: provider.id,
			baseUrl: "https://other.home.lan",
		}),
	).toThrow(/RFC 1918/);
	expect(() =>
		registry.saveProvider({ ...rename, id: provider.id }, "hub-ai", {
			...pin,
			tlsKeySha256: "cd".repeat(32),
		}),
	).toThrow(CERTIFICATE_CHANGED);

	// A damaged pin never falls back to a lookup.
	const row = db.select().from(providers).get();
	const config = JSON.parse(row?.configJson ?? "{}");
	db.update(providers)
		.set({ configJson: JSON.stringify({ ...config, pin: { address: "x" } }) })
		.run();
	await expect(registry.pollProvider(provider.id)).rejects.toThrow(/RFC 1918/);
	expect(() => registry.openSavedConnection(provider.id)).toThrow(/RFC 1918/);
});

it("polls Caddy admin API without Undici Sec-Fetch-Mode headers that Caddy 2.11 rejects with 403", async () => {
	const seenHeaders: http.IncomingHttpHeaders[] = [];
	const server = http.createServer((req, res) => {
		seenHeaders.push(req.headers);
		const hasFetchMetadata = Object.keys(req.headers).some((key) =>
			key.toLowerCase().startsWith("sec-fetch-"),
		);
		if (hasFetchMetadata) {
			res.writeHead(403, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					error: "client is not allowed to access from origin ''",
				}),
			);
			return;
		}
		if (req.url === "/redirect") {
			res.writeHead(302, { location: "/config/apps/http/servers" });
			res.end();
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ srv0: { listen: [":80"], routes: [] } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => {
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	const origin = `http://127.0.0.1:${port}`;

	// Node built-in fetch attaches Sec-Fetch-Mode: cors, triggering Caddy 2.11's 403.
	const undiciResponse = await fetch(`${origin}/config/apps/http/servers`);
	expect(undiciResponse.status).toBe(403);
	expect(seenHeaders.at(-1)?.["sec-fetch-mode"]).toBe("cors");

	// directHttpFetch omits Fetch Metadata headers, enforces origin bounds, and leaves redirects unfollowed.
	const direct = directHttpFetch(origin);
	const request = connectionRequest("caddy", origin, undefined, {
		fetchImpl: direct,
	});
	expect(await request("/config/apps/http/servers")).toEqual({
		srv0: { listen: [":80"], routes: [] },
	});
	expect(
		Object.keys(seenHeaders.at(-1) ?? {}).filter((k) =>
			k.toLowerCase().startsWith("sec-fetch-"),
		),
	).toEqual([]);
	await expect(request("/redirect")).rejects.toThrow("redirect rejected");
	await expect(direct("http://127.0.0.1:9999/")).rejects.toThrow(/escaped/);

	// Unpinned Caddy connectionRequest routes through directHttpFetch instead of globalThis.fetch.
	const globalFetch = vi.fn(async () => new Response("{}"));
	vi.stubGlobal("fetch", globalFetch);
	onTestFinished(() => void vi.unstubAllGlobals());
	const caddyReq = connectionRequest("caddy", origin, undefined);
	expect(await caddyReq("/config/apps/http/servers")).toEqual({
		srv0: { listen: [":80"], routes: [] },
	});
	expect(globalFetch).not.toHaveBeenCalled();
});

it("ends a direct request that a server closes without an answer", async () => {
	const server = net.createServer((socket) => {
		socket.once("data", () =>
			socket.end(
				"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n",
			),
		);
		socket.on("error", () => undefined);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => void server.close());
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	await expect(directHttpFetch(origin)(`${origin}/`)).rejects.toThrow(
		"Provider closed the connection early",
	);
});

it("ends a pinned request that a server closes without an answer", async () => {
	const server = net.createServer((socket) => {
		socket.once("data", () =>
			socket.end(
				"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n",
			),
		);
		socket.on("error", () => undefined);
	});
	const port = await listen(server);
	const origin = "http://radarr.home.lan:8080";
	const pin: OriginPin = {
		address: "10.20.0.5",
		pinnedAt: now.toISOString(),
	};
	const { reach } = localReach(port);
	await expect(pinnedFetch(origin, pin, reach)(`${origin}/`)).rejects.toThrow(
		"Provider closed the connection early",
	);
});
