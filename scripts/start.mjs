// Precedence: shell or container environment, then .env.local, then loopback defaults.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Relative paths in .env.local and the defaults resolve from the app, not the launch folder,
// so starting from elsewhere never opens a second, empty database or KB. Paths given in the
// shell keep meaning what they meant where the command was typed.
for (const key of ["DATABASE_URL", "ANCHARR_KB_DIR"]) {
	if (process.env[key]) process.env[key] = path.resolve(process.env[key]);
}
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

if (existsSync(".env.local")) process.loadEnvFile(".env.local");
process.env.NITRO_HOST ||= "127.0.0.1";
process.env.PORT ||= "3077";
process.env.BETTER_AUTH_URL ||= `http://localhost:${process.env.PORT}`;

await import("../.output/server/index.mjs");
