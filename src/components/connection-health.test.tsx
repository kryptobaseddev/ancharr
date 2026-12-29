import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import {
	connectionHealth,
	pairingPreflight,
	signInAccess,
	staleAfterMs,
} from "./connection-health";
import {
	Connections,
	PairForm,
	ScheduleOffer,
	SignInAddress,
} from "./connection-manager";
import { Health, ProviderReadings } from "./connections";
import { revealOnce } from "./hub-navigation";

afterEach(() => vi.unstubAllGlobals());

const now = Date.parse("2030-01-02T00:00:00Z");
const at = (msAgo: number) => new Date(now - msAgo).toISOString();
const reading = (ok: boolean, msAgo: number) => ({
	ok,
	checkedAt: at(msAgo),
	detail: ok ? "1 item reported." : "Refused",
	items: [],
});
const hour = 60 * 60_000;

it("shows when the last backup succeeded, and says so when that is not known", () => {
	const shown = (
		ok: boolean,
		backups: NonNullable<Provider["reading"]>["backups"],
	) =>
		renderToStaticMarkup(
			<Health
				provider={
					{
						id: "p",
						driver: "sonarr",
						name: "Sonarr",
						baseUrl: "http://192.0.2.1",
						updatedAt: at(0),
						reading: { ...reading(ok, 0), backups },
					} as Provider
				}
			/>,
		);
	const backup = { name: "System backup", lastAttemptAt: null };
	expect(shown(true, [{ ...backup, lastSuccessAt: at(hour) }])).toContain(
		`Last backup: <time dateTime="${at(hour)}">`,
	);
	expect(shown(true, [{ ...backup, lastSuccessAt: null }])).toContain(
		"Last backup: not known",
	);
	// A service that reports none, or that did not answer, claims nothing.
	expect(shown(true, undefined)).not.toContain("backup");
	expect(shown(false, [{ ...backup, lastSuccessAt: null }])).not.toContain(
		"backup",
	);
});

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

it.each([
	[true, "Open Connections to see why and check again."],
	[false, "Ask an administrator to check these connections."],
])("marks old, failed and unchecked sources beside their rows (admin: %s)", (isAdmin, next) => {
	const source = (id: string, reading?: Provider["reading"]): Provider => ({
		id,
		name: id,
		driver: "pihole",
		baseUrl: "http://192.0.2.1",
		updatedAt: at(0),
		reading,
	});
	const read = (ok: boolean, msAgo: number): Provider["reading"] => ({
		ok,
		checkedAt: new Date(Date.now() - msAgo).toISOString(),
		detail: "",
		items: ok ? [{ id: "a", name: "nas.test", kind: "dns", status: "A" }] : [],
	});
	const show = (providers: Provider[]) =>
		renderToStaticMarkup(
			<ProviderReadings
				view="network"
				inspect={() => undefined}
				model={{
					sample: false,
					failed: false,
					busy: false,
					notice: "",
					isAdmin,
					canSave: false,
					signInOrigin: undefined,
					userId: undefined,
					load: async () => undefined,
					change: async () => false,
					providers,
				}}
			/>,
		);
	const html = show([
		source("Fresh", read(true, 0)),
		source("Old", read(true, 25 * hour)),
		source("Broken", read(false, 0)),
		source("New"),
	]);
	expect(html).toContain("Not current · Old<");
	expect(html).toContain("Last check failed · Broken<");
	expect(html).toContain("Not checked yet · New<");
	expect(html).toContain(next);
	const fresh = show([source("Fresh", read(true, 0))]);
	expect(fresh).not.toContain("Not current");
	expect(fresh).not.toContain(next);
});

it("offers hourly checks in one press where Ancharr would forget the device names", () => {
	const shown = (driver: Provider["driver"], every?: 60 | 360 | 1440) =>
		renderToStaticMarkup(
			<Connections
				model={{
					sample: false,
					failed: false,
					busy: false,
					notice: "",
					isAdmin: true,
					canSave: true,
					signInOrigin: undefined,
					userId: undefined,
					load: async () => undefined,
					change: async () => false,
					providers: [
						{
							id: "one",
							name: "Mine",
							driver,
							baseUrl: "http://192.0.2.1",
							updatedAt: at(0),
							...(every && {
								schedule: {
									intervalMinutes: every,
									nextAt: at(0),
									failures: 0,
								},
							}),
						},
					],
				}}
			/>,
		);
	const offer = "Check every hour";
	for (const html of [
		shown("pihole"),
		shown("adguard"),
		shown("technitium", 1440),
	]) {
		expect(html).toContain("forgets device names a day after the last check");
		expect(html).toContain(offer);
	}
	for (const html of [
		shown("pihole", 60),
		shown("pihole", 360),
		shown("npm", 1440),
	])
		expect(html).not.toContain(offer);
	// A connection saved before checks ran by default, and one that never starts them itself.
	expect(shown("npm")).toContain(offer);
	expect(shown("npm")).not.toContain("forgets device names");
	expect(shown("beszel")).toContain("Check every 15 minutes");
	expect(shown("plex")).toContain("off, because each start, pause or end");
	expect(shown("home-assistant")).toContain("may block Ancharr");
	expect(shown("home-assistant")).toContain(offer);
	expect(shown("pihole", 60)).toContain("Ancharr checks this by itself");
	expect(shown("pihole")).toContain("Nothing is contacted until you do");
});

it.each([
	true,
	false,
])("turns hourly checks on and reads at once in one press (saved: %s)", async (saved) => {
	type Props = { children?: ReactNode; onClick?: () => Promise<void> };
	const press = (node: ReactNode): Props["onClick"] =>
		Children.toArray(node)
			.filter((child) => isValidElement<Props>(child))
			.map(({ props }) => props.onClick ?? press(props.children))
			.find(Boolean);
	const change = vi.fn(async () => saved);
	const done = vi.fn(() => expect(change).toHaveBeenCalledTimes(saved ? 2 : 1));
	await press(
		ScheduleOffer({
			done,
			provider: {
				id: "one",
				name: "Mine",
				driver: "pihole",
				baseUrl: "http://192.0.2.1",
				updatedAt: at(0),
			},
			model: {
				sample: false,
				failed: false,
				busy: false,
				notice: "",
				isAdmin: true,
				canSave: true,
				signInOrigin: undefined,
				userId: undefined,
				providers: [],
				load: async () => undefined,
				change,
			},
		}),
	)?.();
	expect(change.mock.calls).toEqual([
		[{ action: "schedule", id: "one", intervalMinutes: 60 }],
		...(saved ? [[{ action: "poll", id: "one" }]] : []),
	]);
	expect(done).toHaveBeenCalledOnce();
});

it("brings the card a link asked for into view once per link", () => {
	const location = { hash: "#connections/one" };
	vi.stubGlobal("window", { location });
	const details = { open: false };
	const card = {
		scrollIntoView: vi.fn(),
		focus: vi.fn(),
		querySelector: () => details,
	};
	const reveal = revealOnce();
	const appear = () => reveal(card as Partial<HTMLElement> as HTMLElement);
	reveal(null);
	appear();
	expect(card.scrollIntoView).toHaveBeenCalledOnce();
	expect(card.focus).toHaveBeenCalledWith({ preventScroll: true });
	expect(details.open).toBe(true);
	// A form for another connection was open and is closed again.
	reveal(null);
	appear();
	expect(card.scrollIntoView).toHaveBeenCalledOnce();
	expect(card.focus).toHaveBeenCalledOnce();
	location.hash = "#connections/two";
	appear();
	expect(card.focus).toHaveBeenCalledTimes(2);
});

it("does not promise that only Check contacts a service", () => {
	const html = renderToStaticMarkup(
		<Connections
			model={{
				sample: false,
				failed: false,
				busy: false,
				notice: "",
				isAdmin: true,
				canSave: true,
				signInOrigin: undefined,
				userId: undefined,
				providers: [],
				load: async () => undefined,
				change: async () => false,
			}}
		/>,
	);
	expect(html).toContain("No connections yet");
	expect(html).toContain("offer it in one press");
	expect(html).not.toContain("Nothing is contacted");
	const schedule = { intervalMinutes: 60, nextAt: at(0), failures: 0 } as const;
	expect(connectionHealth({ schedule }, now).hint).toBe(
		"Ancharr checks this by itself.",
	);
});

it("ends Connections with a touch-sized media services link with and without providers", () => {
	const show = (providers: Provider[]) =>
		renderToStaticMarkup(
			<Connections
				model={{
					sample: false,
					failed: false,
					busy: false,
					notice: "",
					isAdmin: true,
					canSave: true,
					signInOrigin: undefined,
					userId: undefined,
					providers,
					load: async () => undefined,
					change: async () => false,
				}}
			/>,
		);
	const provider: Provider = {
		id: "media",
		name: "Synthetic media",
		driver: "sonarr",
		baseUrl: "http://192.0.2.40:8989",
		updatedAt: at(0),
	};
	for (const html of [show([]), show([provider])]) {
		expect(html).toContain('href="#services"');
		expect(html).toContain("Review media services");
		expect(html).toContain("min-h-11");
		expect(html.trim().endsWith("</a>")).toBe(true);
	}
	// Saved connections come first, so the way to the list of new ones is at the top.
	const jump = /<\/svg>Add connection<\/button>/;
	expect(show([provider])).toMatch(jump);
	expect(show([])).not.toMatch(jump);
});

it("gives pairing preflight only where Ancharr's readers define the requirement", () => {
	expect(Object.keys(pairingPreflight).sort()).toEqual([
		"adguard",
		"beszel",
		"npm",
		"opnsense",
		"technitium",
		"traefik",
		"unifi",
	]);
	expect(pairingPreflight.technitium?.join(" ")).toContain("Bearer");
	const npm = pairingPreflight.npm?.join(" ") ?? "";
	expect(npm).toContain("keep two-factor on");
	expect(npm).not.toMatch(
		/\b(disable|without two-factor|turn off two-factor)\b/i,
	);
	const adguard = pairingPreflight.adguard?.join(" ") ?? "";
	expect(adguard).toContain("Basic Auth");
	expect(adguard).toContain("HTTPS");
	const traefik = pairingPreflight.traefik?.join(" ") ?? "";
	expect(traefik).toContain("Basic Auth");
	expect(traefik).toContain("add it manually");
	expect(traefik).toContain("HTTPS");
	const beszel = pairingPreflight.beszel?.join(" ") ?? "";
	expect(beszel).toContain("role: readonly");
	expect(beszel).toContain("HTTPS");
	for (const line of Object.values(pairingPreflight).flat())
		expect(line).not.toMatch(/\d+\.\d+\.\d+\.\d+|\.local\b|https?:\/\//);
});

it("lets an administrator leave Home Assistant states out", () => {
	const provider: Provider = {
		id: "home",
		name: "Home hub",
		driver: "home-assistant",
		baseUrl: "http://192.0.2.20:8123",
		updatedAt: at(0),
	};
	const model = {
		sample: false,
		failed: false,
		busy: false,
		notice: "",
		isAdmin: true,
		canSave: true,
		signInOrigin: undefined,
		userId: undefined,
		providers: [provider],
		load: async () => undefined,
		change: async () => false,
	};
	const off = renderToStaticMarkup(
		<PairForm
			driver="home-assistant"
			provider={provider}
			model={model}
			close={() => undefined}
		/>,
	);
	expect(off).toContain("Save what devices are doing");
	expect(off).toContain('name="homeStates"');
	expect(off).toContain('name="homeRooms"');
	expect(off).toContain('name="homeNetwork"');
	expect(off).toContain("Read network devices (needs an administrator token)");
	expect(off).toContain("Members, the assistant and agent keys can see it too");
	expect(off).not.toContain('checked=""');
	expect(off).toContain("People and presence are never saved");
	const on = renderToStaticMarkup(
		<PairForm
			driver="home-assistant"
			provider={{ ...provider, homeStates: true }}
			model={model}
			close={() => undefined}
		/>,
	);
	expect(on.match(/checked=""/g)).toHaveLength(1);
});

it("shows the configured secure sign-in address and explains the HTTP shortcut", () => {
	const secure = "https://hub.example.org";
	expect(signInAccess(secure, secure)).toBe("secure");
	expect(signInAccess(secure, "http://hub.local")).toBe("http");
	expect(signInAccess(secure, "https://10.0.0.5:3078")).toBe("other");

	const same = renderToStaticMarkup(
		<SignInAddress configured={secure} current={secure} />,
	);
	expect(same).toContain(secure);
	expect(same).toContain("You are on the secure sign-in address.");
	// The shortcut forwards at once, so its explanation has to be on the secure page.
	expect(same).toContain("local HTTP shortcut is optional");
	expect(same).toContain("only forwards to the secure address");
	expect(same).toContain("If it does not open, use the address above");
	expect(same.match(/https?:\/\/[a-z0-9.]+/g)).toEqual([secure]);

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
	expect(localHttp).not.toContain("shortcut");

	// Without HTTPS there is no secure address that a shortcut could forward to.
	const mismatch = renderToStaticMarkup(
		<SignInAddress
			configured="http://localhost:3077"
			current="http://127.0.0.1:3077"
		/>,
	);
	expect(mismatch).toContain("not the configured sign-in address");
	expect(mismatch).not.toMatch(/secure|shortcut/);
});
