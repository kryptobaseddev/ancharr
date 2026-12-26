import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";

import { tanstackStart } from "@tanstack/react-start/plugin/vite";

import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

const config = defineConfig({
	resolve: { tsconfigPaths: true },
	plugins: [
		devtools(),
		nitro({
			// Serve precompressed br/gzip copies of hashed assets (about 4x fewer bytes).
			compressPublicAssets: { gzip: true, brotli: true },
			rollupConfig: { external: [/^@sentry\//] },
			plugins: [
				"./src/server/log-output.ts",
				"./src/server/knowledge.ts",
				"./src/server/provider-freshness.ts",
				"./src/server/routines.ts",
				"./src/server/discovery-recovery.ts",
				"./src/server/setup-agent.ts",
				"./src/server/security-headers.ts",
			],
		}),
		tailwindcss(),
		tanstackStart(),
		viteReact(),
	],
});

export default config;
