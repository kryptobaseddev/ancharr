// Test only: open the knowledge base in a process of its own, from the TypeScript sources.
import { createServer } from "vite";

const server = await createServer({
	configFile: false,
	logLevel: "silent",
	appType: "custom",
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	optimizeDeps: { noDiscovery: true, include: [] },
	plugins: [
		{
			// Accounts have nothing to do with opening knowledge, and would set up their own tables.
			name: "no-accounts",
			enforce: "pre",
			resolveId: (id) =>
				/better-auth\.server(\.ts)?$/.test(id) ? "\0no-accounts" : undefined,
			load: (id) =>
				id === "\0no-accounts"
					? 'export const OWNER_ROLE = "admin"; export const auth = {}; export const authReady = Promise.resolve(); export const authOrigin = "http://localhost";'
					: undefined,
		},
	],
});
const load = (file) => server.ssrLoadModule(file);
const { exportKnowledgeBase } = await load("/src/lib/kb/engine.server.ts");
const { closePrimary } = await load("/src/lib/kb/akb/runtime.server.ts");
console.log("READY");
if (process.env.WAIT_FOR_GO)
	await new Promise((resolve) => process.stdin.once("data", resolve));
try {
	console.log(`OPENED ${JSON.stringify(await exportKnowledgeBase())}`);
} catch (error) {
	console.log(`REFUSED ${error.message}`);
}
await closePrimary();
await server.close();
process.exit(0);
