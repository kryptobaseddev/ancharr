import QRCode from "qrcode";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { AuthSession } from "#/lib/auth-client";
import { AccountSettings, authenticatorSecret } from "./account-settings";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const generate = vi.hoisted(() => vi.fn());
const pushSettingsSpy = vi.hoisted(() => vi.fn());
vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: () => ({ refetch: vi.fn() }),
		oneTimeToken: { generate },
		passkey: {
			listUserPasskeys: vi.fn().mockResolvedValue({ data: [], error: null }),
		},
		listSessions: vi.fn().mockResolvedValue({ data: [], error: null }),
		listAccounts: vi.fn().mockResolvedValue({ data: [], error: null }),
	},
}));
vi.mock("#/lib/auth-methods", () => ({
	useAuthMethods: () => ({
		username: false,
		emailOtp: false,
		phone: false,
		multiSession: false,
		oneTimeToken: true,
		oauthProviders: [],
	}),
}));
vi.mock("./push-settings", () => ({
	PushSettings: (props: { isAdmin?: boolean }) => {
		pushSettingsSpy(props);
		return null;
	},
}));

// It asks the hub by itself; scripts/check-pins.mjs tests it in a browser.
vi.mock("./pin-settings", () => ({ PinSettings: () => null }));

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

function button(label: string) {
	if (!tree) throw new Error("Account settings did not mount");
	const found = tree.root
		.findAllByType("button")
		.find((item) => item.children.includes(label));
	if (!found) throw new Error(`Missing button: ${label}`);
	return found;
}

it("keeps authenticator enrollment local and retains a manual fallback", async () => {
	const uri =
		"otpauth://totp/Ancharr:owner%40example.test?secret=SYNTHETIC2FAKEY&issuer=Ancharr";
	expect(authenticatorSecret(uri)).toBe("SYNTHETIC2FAKEY");
	expect(authenticatorSecret("manual-setup-key")).toBe("manual-setup-key");
	const image = await QRCode.toDataURL(uri, {
		errorCorrectionLevel: "M",
		margin: 2,
		width: 224,
	});
	expect(image).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
});

it("keeps a full-privilege one-time token out of localStorage and sessionStorage", async () => {
	const token = "synthetic-full-privilege-one-time-token";
	const writeText = vi.fn().mockResolvedValue(undefined);
	const localSetItem = vi.fn();
	const sessionSetItem = vi.fn();
	const localStorage = { setItem: localSetItem };
	const sessionStorage = { setItem: sessionSetItem };
	vi.stubGlobal("localStorage", localStorage);
	vi.stubGlobal("sessionStorage", sessionStorage);
	vi.stubGlobal("window", {
		localStorage,
		sessionStorage,
		location: new URL("http://localhost:3077/#settings"),
		history: { replaceState: vi.fn() },
	});
	vi.stubGlobal("navigator", { clipboard: { writeText } });
	generate.mockResolvedValue({ data: { token }, error: null });
	const session = {
		user: {
			id: "owner-test",
			name: "Test Owner",
			email: "owner@example.test",
			twoFactorEnabled: false,
		},
		session: { id: "session-test", token: "synthetic-browser-cookie-token" },
	} as AuthSession;

	await act(async () => {
		tree = create(
			<AccountSettings
				session={session}
				onSignOut={async () => undefined}
				onViewSample={() => undefined}
				onAddAccount={() => undefined}
			/>,
		);
	});
	await act(async () => {
		await button("Create one-time access token").props.onClick();
	});
	expect(generate).toHaveBeenCalledOnce();
	expect(JSON.stringify(tree?.toJSON())).toContain(token);

	await act(async () => {
		await button("Copy token").props.onClick();
	});
	expect(writeText).toHaveBeenCalledWith(token);
	await act(async () => {
		button("Hide token").props.onClick();
	});
	expect(JSON.stringify(tree?.toJSON())).not.toContain(token);
	expect(localSetItem).not.toHaveBeenCalled();
	expect(sessionSetItem).not.toHaveBeenCalled();
});

it("passes member and administrator push access from the account session", async () => {
	vi.stubGlobal("window", {
		location: new URL("http://localhost:3077/#settings"),
		history: { replaceState: vi.fn() },
	});
	const baseUser = {
		id: "user-test",
		name: "Test User",
		email: "user@example.test",
		twoFactorEnabled: false,
	};
	const baseSession = {
		id: "session-test",
		token: "synthetic-browser-cookie-token",
	};

	const cases: [string, AuthSession, boolean][] = [
		[
			"member with access flag",
			{
				user: { ...baseUser, role: "user" },
				session: baseSession,
				access: { canManageUsers: false },
			} as AuthSession,
			false,
		],
		[
			"admin with access flag",
			{
				user: { ...baseUser, role: "admin" },
				session: baseSession,
				access: { canManageUsers: true },
			} as AuthSession,
			true,
		],
		[
			"admin via role fallback",
			{
				user: { ...baseUser, role: "user, admin" },
				session: baseSession,
			} as AuthSession,
			true,
		],
		[
			"anonymous session fails closed",
			{
				user: { ...baseUser, role: "admin", isAnonymous: true },
				session: baseSession,
				access: { canManageUsers: true },
			} as AuthSession,
			false,
		],
	];

	for (const [label, session, expected] of cases) {
		pushSettingsSpy.mockClear();
		await act(async () => {
			tree = create(
				<AccountSettings
					session={session}
					onSignOut={async () => undefined}
					onViewSample={() => undefined}
					onAddAccount={() => undefined}
				/>,
			);
		});
		expect(pushSettingsSpy, label).toHaveBeenLastCalledWith({
			isAdmin: expected,
		});
		await act(async () => tree?.unmount());
		tree = undefined;
	}
});
