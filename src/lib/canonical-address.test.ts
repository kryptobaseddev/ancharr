import { expect, it } from "vitest";
import { localhostAddress } from "./canonical-address";

const home = "http://localhost:3077";

it("sends a loopback address to the localhost address that sign-in accepts", () => {
	expect(localhostAddress(home, "127.0.0.1:3077", "/devices/nas?a=1")).toBe(
		"http://localhost:3077/devices/nas?a=1",
	);
	expect(localhostAddress(home, "[::1]:3077", "/")).toBe(
		"http://localhost:3077/",
	);
	for (const configured of [undefined, " ", "http://127.0.0.1:3077"])
		expect(localhostAddress(configured, "127.0.0.1:3077", "/")).toBe(
			"http://localhost:3077/",
		);
});

it("leaves every other address alone", () => {
	for (const [configured, host, path] of [
		[home, "localhost:3077", "/"],
		[home, "127.0.0.1:3078", "/"],
		[home, "192.0.2.10:3077", "/"],
		[home, "127.0.0.1.example.test:3077", "/"],
		["https://hub.example.test", "127.0.0.1", "/"],
		["https://localhost:3077", "127.0.0.1:3077", "/"],
		[home, undefined, "/"],
		[home, "127.0.0.1:3077", "//evil.example.test"],
		[home, "127.0.0.1:3077", "https://evil.example.test"],
	] as const) {
		const href = localhostAddress(configured, host, path);
		if (href) expect(new URL(href).origin, host).toBe(home);
		else expect(href).toBeUndefined();
	}
	expect(localhostAddress(home, "localhost:3077", "/")).toBeUndefined();
	expect(localhostAddress(home, "192.0.2.10:3077", "/")).toBeUndefined();
});
