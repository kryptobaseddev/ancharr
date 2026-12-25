import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import {
	connectionHealth,
	pairingPreflight,
	signInAccess,
	staleAfterMs,
} from "./connection-health";
import { SignInAddress } from "./connection-manager";
import { ProviderReadings } from "./connections";

const now = Date.parse("2030-01-02T00:00:00Z");
const at = (msAgo: number) => new Date(now - msAgo).toISOString();
const reading = (ok: boolean, msAgo: number) => ({
	ok,
	checkedAt: at(msAgo),
	detail: ok ? "1 item reported." : "Refused",
	items: [],
});
const hour = 60 * 60_000;

it("tells unchecked, working, stale and failed connections apart from saved readings only", () => {
	expect(connectionHealth({}, now)).toMatchObject({
		state: "unchecked",
		action: "Check",
	});
	expect(connectionHealth({ reading: reading(true, hour) }, now)).toMatchObject(
		{
			state: "ok",
			action: "Refresh",
		},
	);
	expect(
		connectionHealth({ reading: reading(true, 25 * hour) }, now),
	).toMatchObject({
		state: "stale",
		action: "Refresh",
	});
	const schedule: Provider["schedule"] = {
		intervalMinutes: 15,
		nextAt: at(0),
		failures: 0,
	};
	expect(staleAfterMs({ schedule })).toBe(30 * 60_000);
	expect(
		connectionHealth({ reading: reading(true, hour), schedule }, now).state,
	).toBe("stale");
	expect(
		connectionHealth(
			{ reading: { ...reading(true, 0), checkedAt: "bad" } },
			now,
		).state,
	).toBe("stale");

	const never = connectionHealth({ reading: reading(false, 0) }, now);
	expect(never).toMatchObject({ state: "failed", action: "Retry" });
	expect(never.lastOkAt).toBeUndefined();
	expect(never.hint).toContain("never worked");
	const recovered = connectionHealth(
		{ reading: reading(false, 0), lastOkAt: at(2 * hour) },
		now,
	);
	expect(recovered).toMatchObject({ state: "failed", lastOkAt: at(2 * hour) });
	expect(recovered.hint).toContain("replaced the earlier readings");
	expect(recovered.hint).not.toMatch(/still|retained|shown elsewhere/);

	// Within clock skew still reads Working; further in the future never does.
	expect(connectionHealth({ reading: reading(true, -60_000) }, now).state).toBe(
		"ok",
	);
	expect(
		connectionHealth({ reading: reading(true, -10 * 60_000) }, now),
	).toMatchObject({ state: "stale", label: "Check time is unclear" });
});

it("shows provider health on Overview when a successful check returned no items", () => {
	const checkedAt = new Date().toISOString();
	const html = renderToStaticMarkup(
		<ProviderReadings
			view="overview"
			inspect={() => undefined}
			model={{
				sample: false,
				failed: false,
				busy: false,
				notice: "",
				isAdmin: false,
				canSave: false,
				signInOrigin: undefined,
				userId: undefined,
				load: async () => undefined,
				change: async () => false,
				providers: [
					{
						id: "dns",
						name: "Private DNS",
						driver: "pihole",
						baseUrl: "http://192.0.2.1",
						updatedAt: checkedAt,
						reading: { ok: true, checkedAt, detail: "No results", items: [] },
					},
				],
			}}
		/>,
	);
	expect(html).toContain("Private DNS");
	expect(html).toContain('data-state="ok"');
	expect(html).toContain(checkedAt);
});

it("gives pairing preflight only where Ancharr's readers define the requirement", () => {
	expect(Object.keys(pairingPreflight).sort()).toEqual(["npm", "technitium"]);
	expect(pairingPreflight.technitium?.join(" ")).toContain("Bearer");
	const npm = pairingPreflight.npm?.join(" ") ?? "";
	expect(npm).toContain("keep two-factor on");
	expect(npm).not.toMatch(
		/\b(disable|without two-factor|turn off two-factor)\b/i,
	);
	for (const line of Object.values(pairingPreflight).flat())
		expect(line).not.toMatch(/\d+\.\d+\.\d+\.\d+|\.local\b|https?:\/\//);
});

it("shows the configured secure sign-in address and explains the HTTP shortcut", () => {
	const secure = "https://hub.example.org";
	expect(signInAccess(secure, secure)).toBe("secure");
	expect(signInAccess(secure, "http://hub.local")).toBe("http");
	expect(signInAccess(secure, "https://10.0.0.5:3078")).toBe("other-https");

	const same = renderToStaticMarkup(
		<SignInAddress configured={secure} current={secure} />,
	);
	expect(same).toContain(secure);
	expect(same).toContain("You are on the secure sign-in address.");

	const http = renderToStaticMarkup(
		<SignInAddress configured={secure} current="http://hub.local" />,
	);
	expect(http).toContain("only forwards to the secure address");
	expect(http).toContain("not for signing in");
	expect(http).toContain("http://hub.local");

	const other = renderToStaticMarkup(
		<SignInAddress configured={secure} current="https://10.0.0.5:3078" />,
	);
	expect(other).toContain("not the configured sign-in address");

	const loopback = "http://127.0.0.1:3000";
	expect(signInAccess(loopback, loopback)).toBe("local-http");
	expect(signInAccess("http://localhost:3000", "http://localhost:3000")).toBe(
		"local-http",
	);
	const localHttp = renderToStaticMarkup(
		<SignInAddress configured={loopback} current={loopback} />,
	);
	expect(localHttp).toContain(loopback);
	expect(localHttp).toContain("configured local HTTP loopback address");
	expect(localHttp).toContain("not HTTPS");
	expect(localHttp).not.toContain("secure sign-in address");
});
