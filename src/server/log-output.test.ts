import { expect, it, vi } from "vitest";

vi.mock("nitro", () => ({ definePlugin: (start: () => void) => start() }));

it("goes on when nobody reads the log any more", async () => {
	const gone = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
	await import("./log-output");
	for (const stream of [process.stdout, process.stderr])
		expect(() => stream.emit("error", gone)).not.toThrow();
});
