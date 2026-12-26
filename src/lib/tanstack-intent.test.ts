import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = process.cwd();
const manifest = JSON.parse(
	readFileSync(resolve(root, "package.json"), "utf8"),
) as {
	devDependencies: Record<string, string>;
	intent: { skills: string[] };
};

it("discovers installed-version TanStack skills through the pinned Intent CLI", () => {
	expect(manifest.devDependencies["@tanstack/intent"]).toBe("0.5.7");
	expect(manifest.intent.skills).toContain("@tanstack/*");
	const catalog = JSON.parse(
		execFileSync("pnpm", ["exec", "intent", "list", "--json"], {
			cwd: root,
			encoding: "utf8",
		}),
	) as {
		skills: Array<{ use: string; packageVersion: string }>;
		warnings: string[];
	};
	expect(catalog.warnings).toEqual([]);
	expect(catalog.skills).toContainEqual(
		expect.objectContaining({
			use: "@tanstack/ai#ai-core",
			packageVersion: "1.15.0",
		}),
	);
	expect(
		catalog.skills.some(
			(skill) =>
				skill.use.startsWith("@tanstack/react-hotkeys#") &&
				skill.packageVersion === "1.1.0",
		),
	).toBe(true);
});
