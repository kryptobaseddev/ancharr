import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

/**
 * Production client-bundle boundary check (T007).
 *
 * Proves that browser-served output in `.output/public` (plain and precompressed
 * `.gz`/`.br` assets) excludes:
 *   1. Server-only adapter modules, endpoints, and Node/DB runtime imports
 *   2. ANCHARR_MASTER_KEY env accesses and secret-sealing helpers/primitives
 *   3. Server-only provider credential storage/wire fields and decoders
 *   4. TanStack Devtools modules and runtime markers
 *   5. Any synthetic canary strings supplied for build verification
 *
 * Also checks non-test client source entrypoints for forbidden value imports of
 * server-only modules and verifies synthetic canaries never live under `src/`.
 * Never reads `.env.local`, `kb/local/`, or `data/*.db`.
 */

const TEXT_EXTENSIONS = new Set([
	".js",
	".mjs",
	".cjs",
	".css",
	".html",
	".json",
	".webmanifest",
	".txt",
	".svg",
]);

const CLIENT_SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.test\.(?:[cm]?[jt]sx?)$/;

export const DEFAULT_CANARY_ENV_KEYS = [
	"ANCHARR_MASTER_KEY",
	"BETTER_AUTH_SECRET",
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"VAPID_PRIVATE_KEY",
	"ANCHARR_EMAIL_WEBHOOK_TOKEN",
	"ANCHARR_SMS_WEBHOOK_TOKEN",
	"ANCHARR_OAUTH_PROXY_SECRET",
];

export const BUNDLE_RULES = [
	{
		id: "tanstack-devtools-module",
		category: "devtools",
		description: "TanStack Devtools module specifier",
		pattern:
			/@tanstack\/(?:react-(?:devtools|query-devtools|router-devtools)|devtools(?:-event-client)?)/,
	},
	{
		id: "tanstack-devtools-runtime",
		category: "devtools",
		description: "TanStack Devtools component or browser runtime marker",
		pattern:
			/\b(?:AncharrDevtools|TanStackDevtools|TanStackRouterDevtoolsPanel|ReactQueryDevtoolsPanel)\b|\bdata-tsd-source\b|\btanstack-devtools\b/,
	},
	{
		id: "server-adapter-module-path",
		category: "adapter-module",
		description: "Server-only adapter module path or specifier",
		pattern:
			/\badapters\/[\w-]+\.server\b/,
	},
	{
		id: "server-adapter-export",
		category: "adapter-module",
		description: "Server-only adapter function or factory identifier",
		pattern:
			/\b(?:handleProvidersRequest|openSavedConnection|readInfra|readMedia|readNas|createProviderRequest|validateProviderOrigin|allowedMethodsForDriver|pinnedFetch|peerKeySha256|inspectRouteProviders|applyRouteProviders|readNpmChoices|technitiumHostsZone|prepareOverseerrReview|approveOverseerrReview|listOverseerrRequests|createProviderScheduler|startProviderScheduler|createProviderBytesRequest|readDockerStats|readOwnHost|handleDockerLogsRequest|readDockerContainerLogs|listArrOverview|prepareDownloadControl|approveDownloadControl|prepareSceneControl|approveSceneControl)\b/,
	},
	{
		id: "server-adapter-runtime-marker",
		category: "adapter-module",
		description: "Server-only adapter endpoint, header, or runtime marker",
		pattern:
			/ancharr\.activePolls|Provider changed during check; run Check again|Automatic checks are off for this provider|\/api\/zones\/records\/(?:get|add|delete)|\/api\/nginx\/proxy-hosts|\/api\/v2\/tailnet\/-\/devices|\/containers\/json|synology-snmp|ugreen-openapi|ancharr\.nas-export\.v[12]|overseerr\.requests\.review|\bX-Plex-Token\b|\bX-Api-Key\b/,
	},
	{
		id: "server-runtime-dependency",
		category: "adapter-module",
		description: "Server-only database or Node transport dependency",
		pattern:
			/\b(?:better-sqlite3|drizzle-orm|node:crypto|node:tls|node:net)\b/,
	},
	{
		id: "master-key-env-access",
		category: "sealing-helper",
		description: "Programmatic ANCHARR_MASTER_KEY env access or binding",
		pattern:
			/(?:\.|\[["'`])ANCHARR_MASTER_KEY\b|\bANCHARR_MASTER_KEY["'`]?\s*[:=]/,
	},
	{
		id: "server-secret-env-access",
		category: "sealing-helper",
		description: "Programmatic server secret env access",
		pattern:
			/(?:\.|\[["'`])(?:BETTER_AUTH_SECRET|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|VAPID_PRIVATE_KEY|ANCHARR_EMAIL_WEBHOOK_TOKEN|ANCHARR_SMS_WEBHOOK_TOKEN|ANCHARR_OAUTH_PROXY_SECRET)\b/,
	},
	{
		id: "sealing-helper-symbol",
		category: "sealing-helper",
		description: "Secret sealing module path or helper function",
		pattern:
			/\b(?:secrets\.server|auth-secret\.server|sealSecret|openSecret|secretDigest|hasMasterKey|serverAuthSecretForSealing)\b/,
	},
	{
		id: "sealing-crypto-primitive",
		category: "sealing-helper",
		description: "Node AES-GCM/HMAC sealing primitive or sealing error string",
		pattern:
			/aes-256-gcm|\b(?:createCipheriv|createDecipheriv|createHmac|setAuthTag|getAuthTag|setAAD)\b|Invalid master key|Unknown credential format|Invalid credential/,
	},
	{
		id: "provider-credential-field",
		category: "credential-field",
		description: "Server-only stored/sealed provider credential field",
		pattern:
			/\b(?:credentialsEnc|credentials_enc|credentialsSealed|credentials_sealed|configJson|config_json|apiKeyEnc|api_key_enc|secretSealed|secret_sealed|providerWriteGrants|provider_write_grants)\b/,
	},
	{
		id: "provider-credential-decoder",
		category: "credential-field",
		description: "Server-only provider credential decoder or error string",
		pattern:
			/\b(?:decodeCredentials|openCredential|fillCredential|runSecrets|readArrKeysFromOverseerr)\b|Saved provider credentials are unreadable|Configure ANCHARR_MASTER_KEY on the hub before (?:reading|saving) credentials|connection-print:/,
	},
];

// Under lib/adapters only the named browser-safe modules may be imported, so a new one fails closed.
const FORBIDDEN_CLIENT_IMPORT_TARGET =
	/(?:\.server(?:\/index)?(?:\.[cm]?[jt]s)?$)|(?:^|[#/])lib\/secrets(?:\.server)?$|(?:^|[#/])lib\/adapters\/(?!(?:providers|docker-logs|download-control)(?:\.[cm]?[jt]s)?$)|(?:^|[#/])db(?:\/(?:index|schema))?(?:\.[cm]?[jt]s)?$|\b(?:better-sqlite3|drizzle-orm|node:crypto|node:tls|node:net)\b/;

function walkFiles(dir) {
	const files = [];
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				files.push(full);
			}
		}
	}
	return files.sort();
}

function classifyBrowserAsset(relPath) {
	if (relPath.endsWith(".map") || relPath.endsWith(".map.gz") || relPath.endsWith(".map.br")) {
		return { kind: "sourcemap" };
	}
	let compression = null;
	let basePath = relPath;
	if (relPath.endsWith(".gz")) {
		compression = "gzip";
		basePath = relPath.slice(0, -3);
	} else if (relPath.endsWith(".br")) {
		compression = "brotli";
		basePath = relPath.slice(0, -3);
	}
	const ext = path.extname(basePath).toLowerCase();
	if (!TEXT_EXTENSIONS.has(ext)) return { kind: "binary" };
	const isJsChunk =
		compression === null &&
		(ext === ".js" || ext === ".mjs") &&
		basePath.startsWith("assets/");
	return { kind: "text", compression, ext, isJsChunk };
}

function readBrowserAsset(fullPath, compression) {
	const raw = readFileSync(fullPath);
	if (compression === "gzip") return gunzipSync(raw).toString("utf8");
	if (compression === "brotli") return brotliDecompressSync(raw).toString("utf8");
	return raw.toString("utf8");
}

function stripComments(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

/**
 * Extract runtime (non-`import type` / non-`export type`) module specifiers
 * from a TypeScript/TSX source file.
 */
function extractRuntimeImportSpecifiers(source) {
	const cleaned = stripComments(source);
	const specifiers = [];
	const staticImportRe =
		/(?:^|[;\n])\s*(?:import|export)\s+(?!type\b)([^;=]+?)\s+from\s*["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(staticImportRe)) {
		const clause = match[1].trim();
		// Skip `{ type Foo, type Bar }` where every named specifier is type-only.
		if (clause.startsWith("{") && clause.endsWith("}")) {
			const inner = clause
				.slice(1, -1)
				.split(",")
				.map((part) => part.trim())
				.filter(Boolean);
			if (inner.length > 0 && inner.every((part) => /^type\s+/.test(part))) {
				continue;
			}
		}
		specifiers.push(match[2]);
	}
	const sideEffectImportRe = /(?:^|[;\n])\s*import\s*["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(sideEffectImportRe)) {
		specifiers.push(match[1]);
	}
	const dynamicImportRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
	for (const match of cleaned.matchAll(dynamicImportRe)) {
		specifiers.push(match[1]);
	}
	return specifiers;
}

function collectClientSourceFiles(srcDir) {
	const targets = [];
	for (const subdir of ["components", "integrations"]) {
		const dir = path.join(srcDir, subdir);
		if (existsSync(dir) && statSync(dir).isDirectory()) {
			for (const full of walkFiles(dir)) {
				if (CLIENT_SOURCE_EXT.test(full) && !TEST_FILE.test(full)) {
					targets.push(full);
				}
			}
		}
	}
	for (const single of [
		"router.tsx",
		"routes/__root.tsx",
		"routes/index.tsx",
		"lib/adapters/providers.ts",
	]) {
		const full = path.join(srcDir, single);
		if (existsSync(full) && statSync(full).isFile()) {
			targets.push(full);
		}
	}
	return targets.sort();
}

function normalizeCanaries(canaries) {
	const list = [];
	for (const entry of canaries ?? []) {
		const name = typeof entry === "string" ? "canary" : entry.name;
		const value = typeof entry === "string" ? entry : entry.value;
		if (typeof value !== "string" || value.length < 8) {
			throw new Error(
				`Synthetic canary "${name}" must be a non-empty string of at least 8 characters`,
			);
		}
		list.push({ name, value });
	}
	return list;
}

export function checkClientBundle({
	publicDir = path.resolve(process.cwd(), ".output/public"),
	srcDir = path.resolve(process.cwd(), "src"),
	canaries = [],
} = {}) {
	const normalizedCanaries = normalizeCanaries(canaries);
	const violations = [];
	let assetsChecked = 0;
	let jsAssetsChecked = 0;
	let compressedAssetsChecked = 0;
	let staticFilesChecked = 0;

	if (!existsSync(publicDir) || !statSync(publicDir).isDirectory()) {
		violations.push({
			category: "build-output",
			rule: "missing-public-dir",
			file: publicDir,
			detail: "Production browser output directory does not exist (run pnpm build first)",
		});
		return {
			ok: false,
			assetsChecked,
			jsAssetsChecked,
			compressedAssetsChecked,
			staticFilesChecked,
			canariesChecked: normalizedCanaries.length,
			violations,
		};
	}

	const publicFiles = walkFiles(publicDir);
	for (const fullPath of publicFiles) {
		const relPath = path.relative(publicDir, fullPath).split(path.sep).join("/");
		const info = classifyBrowserAsset(relPath);
		if (info.kind === "sourcemap") {
			violations.push({
				category: "build-output",
				rule: "client-sourcemap-exposed",
				file: relPath,
				detail: "Source map file must not be published in browser output",
			});
			continue;
		}
		if (info.kind !== "text") continue;

		let content;
		try {
			content = readBrowserAsset(fullPath, info.compression);
		} catch (error) {
			violations.push({
				category: "build-output",
				rule: "unreadable-asset",
				file: relPath,
				detail: `Could not read browser asset (${error instanceof Error ? error.message : String(error)})`,
			});
			continue;
		}

		assetsChecked += 1;
		if (info.isJsChunk) jsAssetsChecked += 1;
		if (info.compression) compressedAssetsChecked += 1;

		for (const rule of BUNDLE_RULES) {
			const match = content.match(rule.pattern);
			if (match) {
				violations.push({
					category: rule.category,
					rule: rule.id,
					file: relPath,
					detail: `${rule.description} (matched: ${match[0]})`,
				});
			}
		}

		for (const canary of normalizedCanaries) {
			if (content.includes(canary.value)) {
				violations.push({
					category: "canary",
					rule: "canary-in-browser-output",
					file: relPath,
					detail: `Synthetic canary "${canary.name}" appeared in browser output`,
				});
			}
		}
	}

	if (jsAssetsChecked === 0) {
		violations.push({
			category: "build-output",
			rule: "no-client-js-chunks",
			file: publicDir,
			detail: "No built JavaScript chunks found under assets/ in browser output",
		});
	}

	if (srcDir && existsSync(srcDir) && statSync(srcDir).isDirectory()) {
		const clientSources = collectClientSourceFiles(srcDir);
		for (const fullPath of clientSources) {
			staticFilesChecked += 1;
			const relPath = path.relative(srcDir, fullPath).split(path.sep).join("/");
			const content = readFileSync(fullPath, "utf8");
			for (const specifier of extractRuntimeImportSpecifiers(content)) {
				if (FORBIDDEN_CLIENT_IMPORT_TARGET.test(specifier)) {
					violations.push({
						category: "client-import-boundary",
						rule: "forbidden-client-import",
						file: `src/${relPath}`,
						detail: `Client module has runtime import of server-only target "${specifier}"`,
					});
				}
			}
		}

		if (normalizedCanaries.length > 0) {
			for (const fullPath of walkFiles(srcDir)) {
				if (!CLIENT_SOURCE_EXT.test(fullPath)) continue;
				const relPath = path.relative(srcDir, fullPath).split(path.sep).join("/");
				const content = readFileSync(fullPath, "utf8");
				for (const canary of normalizedCanaries) {
					if (content.includes(canary.value)) {
						violations.push({
							category: "canary",
							rule: "canary-in-src",
							file: `src/${relPath}`,
							detail: `Synthetic canary "${canary.name}" must never be committed in src/`,
						});
					}
				}
			}
		}
	}

	return {
		ok: violations.length === 0,
		assetsChecked,
		jsAssetsChecked,
		compressedAssetsChecked,
		staticFilesChecked,
		canariesChecked: normalizedCanaries.length,
		violations,
	};
}

function parseCliArgs(argv) {
	const options = {
		publicDir: path.resolve(process.cwd(), ".output/public"),
		srcDir: path.resolve(process.cwd(), "src"),
		canaries: [],
		json: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			continue;
		} else if (arg === "--public-dir") {
			options.publicDir = path.resolve(argv[++i] ?? "");
		} else if (arg === "--src-dir") {
			options.srcDir = path.resolve(argv[++i] ?? "");
		} else if (arg === "--no-src") {
			options.srcDir = null;
		} else if (arg === "--json") {
			options.json = true;
		} else if (arg === "--canary") {
			const raw = argv[++i] ?? "";
			const eq = raw.indexOf("=");
			if (eq > 0) {
				options.canaries.push({ name: raw.slice(0, eq), value: raw.slice(eq + 1) });
			} else {
				options.canaries.push({ name: `cli-canary-${options.canaries.length + 1}`, value: raw });
			}
		} else if (arg === "--canary-env") {
			const envName = argv[++i] ?? "";
			const value = process.env[envName];
			if (!value) {
				throw new Error(`Canary environment variable "${envName}" must be set and non-empty`);
			}
			options.canaries.push({ name: `env:${envName}`, value });
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return options;
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
	try {
		const options = parseCliArgs(process.argv.slice(2));
		const report = checkClientBundle(options);
		if (options.json) {
			console.log(JSON.stringify(report, null, 2));
		} else if (report.ok) {
			console.log(
				`Verified production client bundle boundary: ${report.jsAssetsChecked} JS chunks, ${report.assetsChecked} browser assets (${report.compressedAssetsChecked} compressed), ${report.staticFilesChecked} client source files, ${report.canariesChecked} synthetic canaries checked.`,
			);
		} else {
			console.error(
				`Client bundle boundary check failed with ${report.violations.length} violation(s):`,
			);
			for (const v of report.violations) {
				console.error(`  [${v.category}/${v.rule}] ${v.file}: ${v.detail}`);
			}
		}
		process.exit(report.ok ? 0 : 1);
	} catch (error) {
		console.error(
			`Client bundle boundary check error: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exit(1);
	}
}
