import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const file = (name) => fileURLToPath(new URL(name, import.meta.url));

it("refuses to run outside the isolated proof container", () => {
	const run = spawnSync(process.execPath, [file("./t173-built-proofs.mjs")], {
		encoding: "utf8",
		env: { PATH: process.env.PATH },
		timeout: 20_000,
	});
	expect(run.status).toBe(2);
	expect(run.stdout + run.stderr).toMatch(/^Refused\. Check container identity\./);
});

it("names the organization in every request that changes something", () => {
	for (const name of ["t173-built-proof.sh", "t173-built-proofs.mjs", "never-contact.mjs", "undo-restart.mjs"]) {
		const source = readFileSync(file(`./${name}`), "utf8");
		const posts = name.endsWith(".sh") ? /-X POST/g : /Cookie: cookie/g;
		const asked = source.match(posts)?.length ?? 0;
		expect(asked, name).toBeGreaterThan(0);
		expect(source.match(/X-Ancharr-Expected-Organization/g)?.length, name).toBe(asked);
	}
});
