import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { stubAuth } from "#/lib/test-auth";

afterEach(() => {
	vi.unstubAllEnvs();
});

/**
 * The server build loads this code more than once: for startup plugins (schedulers, the resumed
 * setup run) and for routes. A module variable is therefore not shared. What an owner can change
 * belongs in SQLite and is read there. Each exception below says why its state may stay in memory.
 */
const allowed: Record<string, string> = {
	"lib/adapters/registry.server.ts pollsHolder": "shared through globalThis",
	"lib/ai/models.server.ts cache":
		"a provider's model list by key, for five minutes",
	"lib/ai/setup-agent/plan.server.ts lastRefresh":
		"a throttle, used by routes only",
	"lib/ai/setup-agent/plan.server.ts rawNames":
		"a device name from the preview an approval has just read; without it the approval is refused",
	"lib/ai/setup-agent/runner.server.ts shared":
		"one runner per copy; the lease in SQLite decides which one drives",
	"lib/ai/setup-agent/store.server.ts holder":
		"marks the running call chain only",
	"lib/ai/setup-agent/tools.server.ts phaseBatch":
		"groups questions for display; the copy that drives the run uses it",
	"lib/audit-context.server.ts context": "marks the running call chain only",
	"lib/adapters/registry.server.ts activePolls": "shared through globalThis",
	"lib/better-auth.server.ts url": "read from the environment once, at load",
	"lib/kb/akb/position.server.ts unsettled":
		"marks an open knowledge file; each copy opens and checks its own",
	"lib/kb/akb/runtime.server.ts registry": "shared through globalThis",
	"lib/kb/akb/runtime.server.ts shared": "shared through globalThis",
	"lib/auth.server.ts admins":
		"proof within one request; another copy refuses it",
	"lib/checks.ts fatal": "marks objects within one validation",
	"lib/kb/akb/generation.server.ts drivers":
		"belongs to an open knowledge file",
	"lib/kb/akb/runtime.server.ts selected":
		"the open file; checked on every refresh",
	"lib/kb/akb/runtime.server.ts store":
		"the open file; checked on every refresh",
	"lib/owner-proof.server.ts issued":
		"proof within one request; another copy refuses it",
	"lib/rate-limit.server.ts failuresPerMinute": "shared through globalThis",
	"lib/rate-limit.server.ts failuresPerHour": "shared through globalThis",
	"lib/rate-limit.server.ts allFailures": "shared through globalThis",
	"lib/rate-limit.server.ts setup": "used by routes only",
	"lib/rate-limit.server.ts actions": "used by routes only",
	"lib/routines/alive.ts shared": "shared through globalThis",
	"lib/routines/engine.server.ts shared": "shared through globalThis",
	"lib/curator/runner.server.ts shared": "shared through globalThis",
	"lib/curator/runner.server.ts active": "shared through globalThis",
	"lib/curator/runner.server.ts deps": "set by tests only",
	"lib/curator/store.server.ts holder": "marks the running call chain only",
};

it("keeps no new state in a module variable without a reason", () => {
	const root = join(import.meta.dirname, "..");
	const found = ["lib", "server", "utils", "routes"].flatMap((folder) =>
		readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
			.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
			// The simulated homelab runs in tests only.
			.filter((file) => !file.startsWith("discovery/homelab/"))
			.flatMap((file) => {
				const source = readFileSync(join(root, folder, file), "utf8");
				const empty = [
					...source.matchAll(
						/^(?:export )?(?:(?:let|var) (\w+)|const (\w+)(?:: [^=\n]+)? =\s*(?:new (?:Map|Set|WeakMap|WeakSet|AsyncLocalStorage)\b(?:<[^()]*>)?\(\)|createLimiter\(|globalThis as (?!typeof)))/gm,
					),
				].map((match) => match[1] ?? match[2]);
				// Any other constant whose content the file changes, object and array literals included.
				const changed = [
					...source.matchAll(/^(?:export )?const (\w+)\b/gm),
				].flatMap(([, name]) =>
					new RegExp(
						`(?<![\\w.])${name}(?:\\.(?:push|pop|shift|unshift|splice|sort|reverse|set|add|delete|clear)\\(|(?:\\.\\w+|\\[[^\\]\\n]+\\])+\\s*(?:=(?![=>])|[+-]=|\\?\\?=|\\+\\+|--))|delete ${name}[.\\[]|Object\\.assign\\(${name}\\b`,
						"m",
					).test(source)
						? [name]
						: [],
				);
				return [...new Set([...empty, ...changed])].map(
					(name) => `${folder}/${file} ${name}`,
				);
			}),
	);
	expect(found.sort()).toEqual(Object.keys(allowed).sort());
});

it("shows a setting changed in one loaded copy to the other", async () => {
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-copies-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	const load = async () => {
		vi.resetModules();
		const { sqlite } = await import("#/db");
		return {
			sqlite,
			registry: await import("#/lib/adapters/registry.server"),
			routines: await import("#/lib/routines/engine.server"),
		};
	};
	const plugins = await load();
	const routes = await load();
	onTestFinished(() => {
		plugins.sqlite.close();
		routes.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const now = new Date("2026-12-24T08:00:00Z");
	const later = new Date("2027-12-24T08:00:00Z");

	// Each setting is read in the plugin copy first, so a cached answer would show.
	const { provider } = routes.registry.saveProvider({
		action: "save",
		driver: "caddy",
		name: "Caddy",
		baseUrl: "http://192.168.1.3:2019",
	});
	const due = () => plugins.registry.claimDueProviders(later, 5);
	expect(due()).toEqual([]);
	const { handleProvidersRequest } = routes.registry;
	const { sessionHeaders, testOrigin } = await import("#/lib/test-auth");
	const schedule = (intervalMinutes: number | null) =>
		handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify({
					action: "schedule",
					id: provider.id,
					intervalMinutes,
				}),
			}),
		);
	expect((await schedule(60)).status).toBe(200);
	expect(due()).toEqual([provider.id]);
	expect((await schedule(null)).status).toBe(200);
	expect(due()).toEqual([]);

	const [routine] = plugins.routines.listRoutines();
	expect(plugins.routines.dueRoutines(later)).toContain(routine?.id);
	if (!routine) throw new Error("no routines");
	routes.routines.configureRoutine(routine.id, { enabled: false }, now);
	expect(plugins.routines.dueRoutines(later)).not.toContain(routine.id);

	expect(plugins.routines.listChecks()).toEqual([]);
	const check = routes.routines.saveCheck(
		{
			title: "Container stopped",
			severity: "warning",
			enabled: true,
			match: {},
			when: {},
		} as never,
		"u-admin",
	);
	expect(plugins.routines.listChecks().map((c) => c.id)).toEqual([check.id]);

	// One check of a connection at a time, whichever copy asks.
	let release = (): void => undefined;
	const held = new Promise<never[]>((resolve) => {
		release = () => resolve([]);
	});
	const slow = { readInfra: () => held };
	const first = plugins.registry.pollProvider(provider.id, slow);
	await expect(routes.registry.pollProvider(provider.id, slow)).rejects.toThrow(
		routes.registry.CHECK_BUSY,
	);
	release();
	expect((await first).reading.ok).toBe(true);
});
