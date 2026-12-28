import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { checkClientBundle } from "./check-client-bundle.mjs";

const tempDirs = [];

function makeFixture({
	assets = {
		"assets/index-CLEAN123.js":
			'console.log("Configure ANCHARR_MASTER_KEY on the server before saving credentials.");',
		"assets/index-CLEAN123.css": "body{margin:0}",
		"sw.js": 'self.addEventListener("fetch",()=>{});',
	},
	compress = true,
	srcFiles = {
		"components/connection-manager.tsx":
			'import type { Provider } from "#/lib/adapters/providers";\nimport { type Notice, type NoticeKind } from "#/lib/kb/akb/notices.server";\nexport const note = "Configure ANCHARR_MASTER_KEY on the server before saving credentials.";\nimport type { StoredCredentials } from "#/lib/adapters/registry.server";\nexport type { Notice, NoticeKind, Provider, StoredCredentials };\n',
		"lib/adapters/providers.ts": "export const drivers = ['technitium'] as const;\n",
		"routes/__root.tsx": 'export const root = "ok";\n',
		"routes/index.tsx": 'export const index = "ok";\n',
		"router.tsx": 'export const router = "ok";\n',
	},
} = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "ancharr-bundle-boundary-"));
	tempDirs.push(dir);
	const publicDir = path.join(dir, "public");
	const srcDir = path.join(dir, "src");
	mkdirSync(publicDir, { recursive: true });
	mkdirSync(srcDir, { recursive: true });

	for (const [rel, content] of Object.entries(assets)) {
		const full = path.join(publicDir, rel);
		mkdirSync(path.dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
		if (compress && !rel.endsWith(".map")) {
			writeFileSync(`${full}.gz`, gzipSync(Buffer.from(content, "utf8")));
			writeFileSync(`${full}.br`, brotliCompressSync(Buffer.from(content, "utf8")));
		}
	}

	for (const [rel, content] of Object.entries(srcFiles)) {
		const full = path.join(srcDir, rel);
		mkdirSync(path.dirname(full), { recursive: true });
		writeFileSync(full, content, "utf8");
	}

	return { dir, publicDir, srcDir };
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("T007 production client-bundle boundary check", () => {
	it("passes on clean browser output with benign ANCHARR_MASTER_KEY setup guidance and type-only server imports", () => {
		const fixture = makeFixture();
		const syntheticMasterCanary = "f0e1d2c3b4a59687".repeat(4);
		const syntheticTokenCanary = "synthetic-provider-canary-9a8b7c6d";

		const result = checkClientBundle({
			publicDir: fixture.publicDir,
			srcDir: fixture.srcDir,
			canaries: [
				{ name: "env:ANCHARR_MASTER_KEY", value: syntheticMasterCanary },
				{ name: "provider-token", value: syntheticTokenCanary },
			],
		});

		expect(result.ok).toBe(true);
		expect(result.violations).toEqual([]);
		expect(result.jsAssetsChecked).toBe(1);
		expect(result.compressedAssetsChecked).toBe(6);
		expect(result.staticFilesChecked).toBe(5);
		expect(result.canariesChecked).toBe(2);
	});

	it("fails closed when publicDir is missing, has no JS chunks, or exposes a sourcemap", () => {
		const missing = checkClientBundle({
			publicDir: path.join(tmpdir(), "ancharr-missing-public-dir-does-not-exist"),
			srcDir: null,
		});
		expect(missing.ok).toBe(false);
		expect(missing.violations[0]?.rule).toBe("missing-public-dir");

		const noJs = makeFixture({
			assets: { "assets/index-ONLYCSS.css": "body{color:red}" },
			compress: false,
		});
		const noJsResult = checkClientBundle({
			publicDir: noJs.publicDir,
			srcDir: null,
		});
		expect(noJsResult.ok).toBe(false);
		expect(noJsResult.violations.map((v) => v.rule)).toContain("no-client-js-chunks");

		const withMap = makeFixture({
			assets: {
				"assets/index-CLEAN123.js": "export const ok = 1;",
				"assets/index-CLEAN123.js.map": '{"version":3,"sources":[]}',
			},
			compress: false,
		});
		const mapResult = checkClientBundle({
			publicDir: withMap.publicDir,
			srcDir: null,
		});
		expect(mapResult.ok).toBe(false);
		expect(mapResult.violations.map((v) => v.rule)).toContain(
			"client-sourcemap-exposed",
		);
	});

	it.each([
		[
			"TanStack Devtools module",
			'import { TanStackDevtools } from "@tanstack/react-devtools";',
			"devtools",
			"tanstack-devtools-module",
		],
		[
			"minified TanStack Devtools runtime marker",
			'document.body.dataset.devtools = "tanstack-devtools";',
			"devtools",
			"tanstack-devtools-runtime",
		],
		[
			"server adapter module path",
			'import "./adapters/registry.server";',
			"adapter-module",
			"server-adapter-module-path",
		],
		[
			"live provider reader",
			"export const x = readInfra;",
			"adapter-module",
			"server-adapter-export",
		],
		[
			"live route provider writer",
			"export const x = applyRouteProviders;",
			"adapter-module",
			"server-adapter-export",
		],
		[
			"Docker log reader module path",
			'import "./adapters/docker-logs.server";',
			"adapter-module",
			"server-adapter-module-path",
		],
		[
			"minified adapter endpoint literal",
			'const u = "/api/zones/records/get?domain=x";',
			"adapter-module",
			"server-adapter-runtime-marker",
		],
		[
			"Node SQLite/crypto dependency",
			'const db = "better-sqlite3";',
			"adapter-module",
			"server-runtime-dependency",
		],
		[
			"ANCHARR_MASTER_KEY env access",
			"const k = process.env.ANCHARR_MASTER_KEY;",
			"sealing-helper",
			"master-key-env-access",
		],
		[
			"sealing helper symbol",
			"export const s = sealSecret;",
			"sealing-helper",
			"sealing-helper-symbol",
		],
		[
			"minified AES-GCM sealing primitive",
			'const c = createCipheriv("aes-256-gcm", k, iv);',
			"sealing-helper",
			"sealing-crypto-primitive",
		],
		[
			"stored provider credential field",
			'const row = { credentialsEnc: "v1.abc" };',
			"credential-field",
			"provider-credential-field",
		],
		[
			"credential decoder error literal",
			'throw new Error("Saved provider credentials are unreadable");',
			"credential-field",
			"provider-credential-decoder",
		],
	])("detects %s leaked into browser JS output", (_label, leakedCode, category, rule) => {
		const fixture = makeFixture({
			assets: { "assets/chunk-LEAK.js": leakedCode },
			compress: false,
		});
		const result = checkClientBundle({
			publicDir: fixture.publicDir,
			srcDir: null,
		});
		expect(result.ok).toBe(false);
		expect(result.violations).toContainEqual(
			expect.objectContaining({
				category,
				rule,
				file: "assets/chunk-LEAK.js",
			}),
		);
	});

	it("detects leaks hidden only in precompressed .gz or .br browser assets", () => {
		const fixture = makeFixture({
			assets: { "assets/index-CLEAN.js": "export const ok = true;" },
			compress: false,
		});
		writeFileSync(
			path.join(fixture.publicDir, "assets/index-CLEAN.js.gz"),
			gzipSync(Buffer.from('const x = { credentialsEnc: "v1.leak" };', "utf8")),
		);
		writeFileSync(
			path.join(fixture.publicDir, "assets/index-CLEAN.js.br"),
			brotliCompressSync(Buffer.from('const a = "aes-256-gcm";', "utf8")),
		);

		const result = checkClientBundle({
			publicDir: fixture.publicDir,
			srcDir: null,
		});
		expect(result.ok).toBe(false);
		expect(result.violations).toContainEqual(
			expect.objectContaining({
				file: "assets/index-CLEAN.js.gz",
				rule: "provider-credential-field",
			}),
		);
		expect(result.violations).toContainEqual(
			expect.objectContaining({
				file: "assets/index-CLEAN.js.br",
				rule: "sealing-crypto-primitive",
			}),
		);
	});

	it("detects synthetic canaries in browser output or src/ without echoing the canary value", () => {
		const canaryValue = "synthetic-canary-secret-44112233";
		const leakedBundle = makeFixture({
			assets: {
				"assets/index-CANARY.js": `window.__bad = "${canaryValue}";`,
			},
			compress: false,
		});
		const bundleResult = checkClientBundle({
			publicDir: leakedBundle.publicDir,
			srcDir: leakedBundle.srcDir,
			canaries: [{ name: "env:ANCHARR_MASTER_KEY", value: canaryValue }],
		});
		expect(bundleResult.ok).toBe(false);
		expect(bundleResult.violations).toContainEqual(
			expect.objectContaining({
				category: "canary",
				rule: "canary-in-browser-output",
				file: "assets/index-CANARY.js",
			}),
		);
		expect(JSON.stringify(bundleResult.violations)).not.toContain(canaryValue);

		const leakedSrc = makeFixture({
			srcFiles: {
				"components/leak.tsx": `export const oops = "${canaryValue}";\n`,
			},
		});
		const srcResult = checkClientBundle({
			publicDir: leakedSrc.publicDir,
			srcDir: leakedSrc.srcDir,
			canaries: [{ name: "synthetic-token", value: canaryValue }],
		});
		expect(srcResult.ok).toBe(false);
		expect(srcResult.violations).toContainEqual(
			expect.objectContaining({
				category: "canary",
				rule: "canary-in-src",
				file: "src/components/leak.tsx",
			}),
		);
		expect(JSON.stringify(srcResult.violations)).not.toContain(canaryValue);
	});

	it("catches forbidden runtime imports of server-only adapter, sealing, and db modules in client source files", () => {
		const fixture = makeFixture({
			srcFiles: {
				"components/bad-adapter.tsx":
					'import { readInfra } from "#/lib/adapters/infra.server";\nexport const x = readInfra;\n',
				"components/bad-sealing.tsx":
					'import { sealSecret } from "#/lib/secrets.server";\nexport const y = sealSecret;\n',
				"components/bad-route.tsx":
					'import { applyRouteProviders } from "#/lib/adapters/route-providers.server";\nexport const z = applyRouteProviders;\n',
				"components/bad-unlisted.tsx":
					'import { create } from "#/lib/adapters/unlisted";\nexport const v = create;\n',
				"components/good-shared.tsx":
					'import { drivers } from "#/lib/adapters/providers";\nimport { dockerLogsPath } from "#/lib/adapters/docker-logs";\nimport { downloadControlFields } from "#/lib/adapters/download-control";\nexport const ok = [drivers, dockerLogsPath, downloadControlFields];\n',
				"components/bad-db.tsx":
					'const mod = () => import("#/db/schema");\nexport const w = mod;\n',
				"components/bad-mixed.tsx":
					'import { type Notice, listPublicProviders } from "#/lib/adapters/registry.server";\nexport type { Notice };\nexport const list = listPublicProviders;\n',
			},
		});
		const result = checkClientBundle({
			publicDir: fixture.publicDir,
			srcDir: fixture.srcDir,
		});
		expect(result.ok).toBe(false);
		const files = result.violations.map((v) => v.file);
		expect(files).toContain("src/components/bad-adapter.tsx");
		expect(files).toContain("src/components/bad-sealing.tsx");
		expect(files).toContain("src/components/bad-route.tsx");
		expect(files).toContain("src/components/bad-unlisted.tsx");
		expect(files).not.toContain("src/components/good-shared.tsx");
		expect(files).toContain("src/components/bad-db.tsx");
		expect(files).toContain("src/components/bad-mixed.tsx");
	});

	it("fails closed when a --canary-env value is unset or empty", () => {
		const script = path.resolve(process.cwd(), "scripts/check-client-bundle.mjs");
		for (const value of [undefined, ""]) {
			const env = { ...process.env, T235_TEST_CANARY: value };
			const result = spawnSync(
				process.execPath,
				[script, "--canary-env", "T235_TEST_CANARY"],
				{ encoding: "utf8", env },
			);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(
				'Canary environment variable "T235_TEST_CANARY" must be set and non-empty',
			);
		}
	});

	it("runs as a CLI with --canary-env and ignores a bare -- separator", () => {
		const fixture = makeFixture();
		const canary = "synthetic-cli-master-key-canary-98765432";
		const script = path.resolve(process.cwd(), "scripts/check-client-bundle.mjs");

		const pass = spawnSync(
			process.execPath,
			[
				script,
				"--",
				"--public-dir",
				fixture.publicDir,
				"--src-dir",
				fixture.srcDir,
				"--canary-env",
				"ANCHARR_MASTER_KEY",
			],
			{
				encoding: "utf8",
				env: { ...process.env, ANCHARR_MASTER_KEY: canary },
			},
		);
		expect(pass.status, pass.stderr).toBe(0);
		expect(pass.stdout).toContain("1 synthetic canaries checked");

		writeFileSync(
			path.join(fixture.publicDir, "assets/index-CLEAN123.js"),
			`console.log("${canary}");`,
		);
		const fail = spawnSync(
			process.execPath,
			[
				script,
				"--public-dir",
				fixture.publicDir,
				"--src-dir",
				fixture.srcDir,
				"--canary-env",
				"ANCHARR_MASTER_KEY",
			],
			{
				encoding: "utf8",
				env: { ...process.env, ANCHARR_MASTER_KEY: canary },
			},
		);
		expect(fail.status).toBe(1);
		expect(fail.stderr).toContain("canary-in-browser-output");
		expect(fail.stderr).not.toContain(canary);
	});
});
