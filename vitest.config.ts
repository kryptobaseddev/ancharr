import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	envDir: false,
	resolve: { tsconfigPaths: true },
	test: {
		// The T177 release gates run for many minutes; scripts/t177-gate.sh sets T177_GATE=1.
		exclude:
			process.env.T177_GATE === "1"
				? [...configDefaults.exclude, ".cleo/**"]
				: [...configDefaults.exclude, ".cleo/**", "**/*.gate.test.ts"],
		// The simulated homelab's guard against the real network (acts on that folder only).
		setupFiles: ["src/lib/discovery/homelab/no-real-network.setup.ts"],
	},
});
