import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddDevice } from "#/components/add-device";
import { dxp8800Inventory } from "#/components/add-device.fixture";
import { AddService } from "#/components/add-service";
import { Connections } from "#/components/connection-manager";
import { providersQueryKey } from "#/components/connections";
import { DeviceDetail } from "#/components/device-detail";
import { deviceCollectionQueryKey } from "#/components/device-inventory-db";
import {
	buildAssistantContext,
	HubAssistantBar,
} from "#/components/hub-assistant";
import { DownloadsView } from "#/components/hub-media";
import { KnowledgeExplorer } from "#/components/knowledge-explorer";
import { requestKnowledge } from "#/components/knowledge-import-review";
import {
	downloadsControlQueryKey,
	mediaRequestsQueryKey,
} from "#/components/media-model";
import { MediaRequests } from "#/components/media-requests";
import { NetworkProfileSetup } from "#/components/network-profile-form";
import { ProviderSettings } from "#/components/provider-settings";
import { PushSettings } from "#/components/push-settings";
import {
	ownerPrivateQueryKeys,
	PwaManager,
	purgeExpiredOwnerWorkspace,
} from "#/components/pwa-manager";
import { RouteSetup } from "#/components/route-setup";
import { routinesQueryKey } from "#/components/routines";
import { setupQueryKey } from "#/components/setup-agent-client";
import {
	TailscaleTagging,
	tailscaleTaggingCapabilityQueryKey,
} from "#/components/tailscale-tagging";
import type { Provider } from "#/lib/adapters/providers";
import {
	actionCatalogQueryKey,
	hubAiSettingsQueryKey,
} from "#/lib/ai/hub-ai-query";
import { authClient } from "#/lib/auth-client";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	knownDevicesQuery,
	WorkspaceUnauthorizedError,
	workspaceSnapshotQuery,
} from "#/lib/kb/workspace-query";
import {
	beginPrivateSnapshotRead,
	clearPrivateOfflineSnapshot,
	formatSnapshotTimestamp,
	getActiveSnapshotOwner,
	isPrivateSnapshotReadCurrent,
	MAX_OFFLINE_SNAPSHOT_AGE_MS,
	markPrivateOfflineSignOut,
	PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY,
	PRIVATE_OFFLINE_SNAPSHOT_KEY,
	readPrivateOfflineSnapshot,
	resetOfflineSnapshotStateForTests,
	savePrivateOfflineSnapshot,
	setActiveSnapshotOwner,
	useSessionExpired,
	validatePrivateOfflineSnapshot,
} from "#/lib/offline-snapshot";
import {
	OfflineWriteBlockedError,
	setOnlineStatusForTests,
} from "#/lib/offline-status";
import { OrganizationChangedError, sessionRequest } from "#/lib/owner-request";
import {
	clearBrowserPush,
	savePushEvents,
	sendTestPush,
} from "#/lib/push-client";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const pwaAuth = vi.hoisted(() => ({
	current: null as null | {
		user: {
			id: string;
			name: string;
			isAnonymous: boolean;
			role: string;
		};
		session: { id: string; expiresAt: string };
		access: {
			canManageUsers: boolean;
			organization?: { id: string; canManage: boolean } | null;
		};
	},
	refetch: vi.fn(async () => undefined),
}));

vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: () => ({
			data: pwaAuth.current,
			error: null,
			isPending: false,
			isRefetching: false,
			refetch: pwaAuth.refetch,
		}),
	},
}));

/** Reads the way Hub does: only for a known session that has not ended. */
function WorkspaceProbe() {
	const { data } = authClient.useSession();
	const expired = useSessionExpired(data?.session.expiresAt);
	const userId = expired ? undefined : data?.user.id;
	const { data: read, isError } = useQuery({
		...workspaceSnapshotQuery(userId ?? "signed-out"),
		enabled: !!userId,
	});
	return (
		<output data-workspace>
			{!userId
				? expired
					? "expired"
					: "sign-in"
				: read
					? "open"
					: isError
						? "failed"
						: "loading"}
		</output>
	);
}

const offlineWorkspaceSource = readFileSync(
	fileURLToPath(new URL("../../public/offline-workspace.js", import.meta.url)),
	"utf8",
);

const futureSessionExpiry = (offsetMs = 60 * 60 * 1000) =>
	new Date(Date.now() + offsetMs).toISOString();

const syntheticArchiveA: KnowledgeArchive = {
	version: 1,
	inventory: {
		owner: "Synthetic Owner A",
		domain: "alpha.lab.example",
		network: {
			subnet: "192.0.2.0/24",
			gateway: { ip: "192.0.2.1", device: "Gateway A" },
			dns: { primary: "192.0.2.11", provider: "Technitium" },
		},
		hosts: [
			{
				id: "nas-alpha",
				name: "Alpha NAS",
				role: "Storage and Docker",
				ip: "192.0.2.42",
				mac: "00:00:5e:00:53:01",
				ssh: "admin@192.0.2.42",
				status: "online",
				url: "https://nas.alpha.lab.example",
				volumes: [{ name: "PoolA", capacity: "16 TB", state: "healthy" }],
				drives: [
					{
						bay: "01",
						model: "Synthetic HDD",
						serial: "SYNTH-SENSITIVE-01",
						size: "8 TB",
						pool: "PoolA",
						status: "healthy",
					},
				],
			},
		],
		services: [
			{
				id: "plex-alpha",
				name: "Plex Alpha",
				category: "Media",
				host: "nas-alpha",
				ip: "192.0.2.42",
				port: 32400,
				domain: "plex.alpha.lab.example",
				url: "https://plex.alpha.lab.example",
				probe: { type: "http", url: "http://192.0.2.42:32400/identity" },
			},
		],
		links: [{ from: "nas-alpha", to: "nas-alpha", label: "Local" }],
	},
	facts: [
		{
			slug: "alpha-backup-runbook",
			category: "runbook",
			title: "Alpha backup verification",
			summary: "Synthetic owner A runbook summary.",
			content: "Verify PoolA snapshots every Sunday using synthetic data.",
			tags: ["backup", "alpha"],
			confidence: "verified",
		},
	],
};

const syntheticArchiveB: KnowledgeArchive = {
	version: 1,
	inventory: {
		owner: "Synthetic Owner B",
		domain: "beta.lab.example",
		hosts: [
			{
				id: "nas-beta",
				name: "Beta NAS",
				role: "Backup NAS",
				ip: "198.51.100.20",
				status: "online",
			},
		],
		services: [],
	},
	facts: [
		{
			slug: "beta-note",
			category: "decision",
			title: "Beta storage note",
			summary: "Synthetic owner B summary.",
			content: "Owner B only record.",
		},
	],
};

const syntheticProviders: Provider[] = [
	{
		id: "dns-1",
		driver: "technitium",
		name: "Synthetic DNS",
		baseUrl: "https://192.0.2.11",
		updatedAt: "2026-01-01T00:00:00Z",
	},
	{
		id: "ts-1",
		driver: "tailscale",
		name: "Synthetic Tailscale",
		baseUrl: "https://api.tailscale.com",
		updatedAt: "2026-01-01T00:00:00Z",
	},
];

/** The hub names the organization whose records it answers with. */
const workspaceAnswer = (archive: KnowledgeArchive, organization = "home") =>
	Response.json(archive, {
		headers: { "X-Ancharr-Organization": organization },
	});

function createMemoryStorage(): Storage {
	const store = new Map<string, string>();
	return {
		get length() {
			return store.size;
		},
		clear() {
			store.clear();
		},
		getItem(key: string) {
			return store.get(key) ?? null;
		},
		key(index: number) {
			return [...store.keys()][index] ?? null;
		},
		removeItem(key: string) {
			store.delete(key);
		},
		setItem(key: string, value: string) {
			store.set(key, value);
		},
	};
}

function render(element: ReactElement): string {
	return renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			{element}
		</QueryClientProvider>,
	);
}

/** Lightweight DOM + VM harness that executes the real `public/offline-workspace.js`. */
function runStaticOfflineFallback(options: {
	storage: Storage;
	now?: () => number;
	pathname?: string;
	hash?: string;
}) {
	class MockNode {
		tagName: string;
		className = "";
		disabled = false;
		attrs = new Map<string, string>();
		children: (MockNode | string)[] = [];
		listeners = new Map<string, ((event?: unknown) => void)[]>();

		constructor(tagName: string) {
			this.tagName = tagName;
		}
		setAttribute(name: string, value: string) {
			this.attrs.set(name, value);
		}
		getAttribute(name: string) {
			return this.attrs.get(name) ?? null;
		}
		appendChild(child: MockNode | string) {
			this.children.push(child);
			return child;
		}
		append(...nodes: (MockNode | string)[]) {
			this.children.push(...nodes);
		}
		addEventListener(type: string, fn: (event?: unknown) => void) {
			this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
		}
		get textContent(): string {
			return this.children
				.map((c) => (typeof c === "string" ? c : c.textContent))
				.join(" ");
		}
		set textContent(value: string) {
			this.children = value ? [value] : [];
		}
		findAll(predicate: (node: MockNode) => boolean): MockNode[] {
			const out: MockNode[] = [];
			if (predicate(this)) out.push(this);
			for (const child of this.children) {
				if (child instanceof MockNode) out.push(...child.findAll(predicate));
			}
			return out;
		}
	}

	const root = new MockNode("main");
	const winListeners = new Map<string, ((event?: unknown) => void)[]>();
	const docListeners = new Map<string, ((event?: unknown) => void)[]>();
	const timers = new Map<number, { fn: () => void; delay: number }>();
	let nextTimerId = 1;
	let currentNow = options.now ? options.now() : Date.now();
	const getNow = () => (options.now ? options.now() : currentNow);

	const MockDate = class extends Date {
		constructor(...args: unknown[]) {
			if (args.length === 0) super(getNow());
			else super(...(args as [string | number]));
		}
		static override now() {
			return getNow();
		}
	};

	const windowObj = {
		localStorage: options.storage,
		location: {
			pathname: options.pathname ?? "/",
			hash: options.hash ?? "",
			reload: vi.fn(),
		},
		history: { replaceState: vi.fn() },
		addEventListener: (type: string, fn: (event?: unknown) => void) => {
			winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
		},
		removeEventListener: (type: string, fn: (event?: unknown) => void) => {
			winListeners.set(
				type,
				(winListeners.get(type) ?? []).filter((item) => item !== fn),
			);
		},
		setTimeout: (fn: () => void, delay = 0) => {
			const id = nextTimerId++;
			timers.set(id, { fn, delay });
			return id;
		},
		clearTimeout: (id: number) => {
			timers.delete(id);
		},
	};

	const documentObj = {
		readyState: "complete",
		getElementById: (id: string) => (id === "offline-root" ? root : null),
		createElement: (tag: string) => new MockNode(tag),
		createTextNode: (text: string) => text,
		addEventListener: (type: string, fn: (event?: unknown) => void) => {
			docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
		},
		removeEventListener: (type: string, fn: (event?: unknown) => void) => {
			docListeners.set(
				type,
				(docListeners.get(type) ?? []).filter((item) => item !== fn),
			);
		},
	};

	runInContext(
		offlineWorkspaceSource,
		createContext({
			window: windowObj,
			document: documentObj,
			navigator: { onLine: false },
			Date: MockDate,
			fetch: vi.fn(),
		}),
	);

	return {
		root,
		timers,
		advanceClock(ms: number) {
			currentNow += ms;
		},
		fireWindow(type: string, event?: unknown) {
			for (const fn of [...(winListeners.get(type) ?? [])]) fn(event);
		},
		fireDocument(type: string, event?: unknown) {
			for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
		},
		fireTimers() {
			for (const [id, entry] of [...timers.entries()]) {
				timers.delete(id);
				entry.fn();
			}
		},
	};
}

describe("T240 private offline snapshot lifecycle & isolation", () => {
	const originalWindow = globalThis.window;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		const storage = createMemoryStorage();
		Object.defineProperty(globalThis, "window", {
			value: {
				localStorage: storage,
				location: { hash: "" },
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			},
			configurable: true,
			writable: true,
		});
		resetOfflineSnapshotStateForTests();
		setOnlineStatusForTests(true);
	});

	afterEach(() => {
		setOnlineStatusForTests(undefined);
		resetOfflineSnapshotStateForTests();
		globalThis.fetch = originalFetch;
		Object.defineProperty(globalThis, "window", {
			value: originalWindow,
			configurable: true,
			writable: true,
		});
	});

	it("persists timestamped session-bound sanitized owner inventory and KB data and strips sensitive fields", async () => {
		const sessionExpiry = futureSessionExpiry(2 * 60 * 60 * 1000);
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a-1",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: sessionExpiry,
		});
		globalThis.fetch = vi.fn(async () =>
			workspaceAnswer(syntheticArchiveA),
		) as typeof fetch;

		const client = new QueryClient();
		const result = await client.query(workspaceSnapshotQuery("owner-a"));
		expect(result.userId).toBe("owner-a");

		const snapshot = readPrivateOfflineSnapshot();
		expect(snapshot).not.toBeNull();
		expect(snapshot?.role).toBe("owner");
		expect(snapshot?.userId).toBe("owner-a");
		expect(snapshot?.sessionId).toBe("sess-a-1");
		expect(snapshot?.ownerName).toBe("Owner A");
		expect(snapshot?.sessionExpiresAt).toBe(sessionExpiry);
		expect(Date.parse(snapshot?.expiresAt ?? "")).toBeLessThanOrEqual(
			Date.parse(sessionExpiry),
		);
		expect(Number.isNaN(Date.parse(snapshot?.capturedAt ?? ""))).toBe(false);
		expect(snapshot?.inventory.hosts?.[0]?.name).toBe("Alpha NAS");
		expect(snapshot?.facts[0]?.title).toBe("Alpha backup verification");

		const serialized = window.localStorage.getItem(
			PRIVATE_OFFLINE_SNAPSHOT_KEY,
		);
		expect(serialized).not.toContain("SYNTH-SENSITIVE-01");
		expect(serialized).not.toContain("00:00:5e:00:53:01");
		expect(serialized).not.toContain("admin@192.0.2.42");
		expect(serialized).not.toContain("/identity");
	});

	it("rewrites stored knowledge to summaries and drops port forwards", () => {
		const now = Date.now();
		const prior = {
			version: 1,
			role: "owner",
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			capturedAt: new Date(now).toISOString(),
			sessionExpiresAt: futureSessionExpiry(),
			expiresAt: new Date(now + 60 * 60_000).toISOString(),
			inventory: {
				...syntheticArchiveA.inventory,
				network: {
					...syntheticArchiveA.inventory.network,
					gateway: {
						...syntheticArchiveA.inventory.network?.gateway,
						portForwards: [
							{ external: 443, target: "192.0.2.42:443", service: "Plex" },
						],
					},
				},
			},
			facts: syntheticArchiveA.facts,
		};
		window.localStorage.setItem(
			PRIVATE_OFFLINE_SNAPSHOT_KEY,
			JSON.stringify(prior),
		);

		const snapshot = readPrivateOfflineSnapshot(now);
		const stored = JSON.parse(
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY) ?? "null",
		) as typeof prior;
		expect(snapshot?.facts[0]?.content).toBe(
			syntheticArchiveA.facts[0]?.summary,
		);
		expect(stored.facts[0]?.content).toBe(syntheticArchiveA.facts[0]?.summary);
		expect(stored.inventory.network?.gateway?.portForwards).toBeUndefined();
	});

	it("enforces local session expiry and 24h cap consistently and purges expired/tampered records", () => {
		const baseNow = Date.parse("2026-12-27T10:00:00.000Z");
		const shortSessionExpiry = new Date(baseNow + 30 * 60 * 1000).toISOString();
		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-short",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: shortSessionExpiry,
			},
			baseNow,
		);
		const token = beginPrivateSnapshotRead("owner-a");
		expect(
			savePrivateOfflineSnapshot(
				token,
				syntheticArchiveA,
				new Date(baseNow).toISOString(),
				baseNow,
			),
		).toBe(true);

		// Valid before Better Auth session expiry
		expect(readPrivateOfflineSnapshot(baseNow + 15 * 60 * 1000)?.userId).toBe(
			"owner-a",
		);

		// Expired once Better Auth session expiry passes -> returns null AND purges storage
		expect(readPrivateOfflineSnapshot(baseNow + 30 * 60 * 1000 + 1)).toBeNull();
		expect(
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY),
		).toBeNull();

		// Long 7-day Better Auth session is still capped to 24 hours offline
		const sevenDayExpiry = new Date(
			baseNow + 7 * 24 * 60 * 60 * 1000,
		).toISOString();
		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-long",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: sevenDayExpiry,
			},
			baseNow,
		);
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-a"),
				syntheticArchiveA,
				new Date(baseNow).toISOString(),
				baseNow,
			),
		).toBe(true);
		const capped = readPrivateOfflineSnapshot(baseNow);
		expect(Date.parse(capped?.expiresAt ?? "")).toBe(
			baseNow + MAX_OFFLINE_SNAPSHOT_AGE_MS,
		);
		expect(
			readPrivateOfflineSnapshot(baseNow + MAX_OFFLINE_SNAPSHOT_AGE_MS + 1),
		).toBeNull();
		expect(
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY),
		).toBeNull();

		// Already-expired Better Auth session cannot activate owner persistence
		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-expired",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: new Date(baseNow - 1000).toISOString(),
			},
			baseNow,
		);
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-a"),
				syntheticArchiveA,
				new Date(baseNow).toISOString(),
				baseNow,
			),
		).toBe(false);
	});

	it("never persists a snapshot for non-owner/member or signed-out sessions and clears prior owner cache", () => {
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: futureSessionExpiry(),
		});
		const tokenA = beginPrivateSnapshotRead("owner-a");
		expect(savePrivateOfflineSnapshot(tokenA, syntheticArchiveA)).toBe(true);
		expect(readPrivateOfflineSnapshot()?.userId).toBe("owner-a");

		setActiveSnapshotOwner(null);
		expect(readPrivateOfflineSnapshot()).toBeNull();

		const memberToken = beginPrivateSnapshotRead("member-1");
		expect(savePrivateOfflineSnapshot(memberToken, syntheticArchiveA)).toBe(
			false,
		);
		expect(readPrivateOfflineSnapshot()).toBeNull();
	});

	it("prevents pending reads from repopulating cache after sign-out, session expiry, account switch, or sample switch", async () => {
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: futureSessionExpiry(),
		});
		let resolveSlowFetch!: (response: Response) => void;
		globalThis.fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveSlowFetch = resolve;
				}),
		) as typeof fetch;

		const client = new QueryClient();
		let abortedDuringExpiry = false;
		globalThis.fetch = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((resolve) => {
					init?.signal?.addEventListener("abort", () => {
						abortedDuringExpiry = true;
					});
					resolveSlowFetch = resolve;
				}),
		) as typeof fetch;

		const queryOpt = workspaceSnapshotQuery("owner-a");
		const allOwnerAKeys = [
			knownDevicesQuery("owner-a").queryKey,
			deviceCollectionQueryKey("owner-a"),
			providersQueryKey("owner-a"),
			routinesQueryKey("owner-a"),
			setupQueryKey("owner-a"),
			setupQueryKey("owner-a", "run-1"),
			["setup-model", "owner-a"] as const,
			hubAiSettingsQueryKey("owner-a"),
			actionCatalogQueryKey("owner-a"),
			mediaRequestsQueryKey("owner-a"),
			downloadsControlQueryKey("owner-a"),
			tailscaleTaggingCapabilityQueryKey("owner-a"),
			["scene-control", "owner-a"] as const,
		];
		const otherOwnerKeys = [
			deviceCollectionQueryKey("owner-b"),
			tailscaleTaggingCapabilityQueryKey("owner-b"),
			providersQueryKey("owner-b"),
		];
		for (const key of allOwnerAKeys) {
			client.setQueryData(key, { scopedTo: "owner-a" });
		}
		for (const key of otherOwnerKeys) {
			client.setQueryData(key, { scopedTo: "owner-b" });
		}
		let tagCapabilityAborted = false;
		let resolveTagCapability!: (value: unknown) => void;
		const pendingTagCapability = client
			.query({
				queryKey: tailscaleTaggingCapabilityQueryKey("owner-a"),
				queryFn: ({ signal }) =>
					new Promise((resolve) => {
						signal.addEventListener("abort", () => {
							tagCapabilityAborted = true;
						});
						resolveTagCapability = resolve;
					}),
			})
			.catch(() => undefined);
		let deviceCollectionAborted = false;
		let resolveDeviceCollection!: (value: unknown) => void;
		const pendingDeviceCollection = client
			.query({
				queryKey: deviceCollectionQueryKey("owner-a"),
				queryFn: ({ signal }) =>
					new Promise((resolve) => {
						signal.addEventListener("abort", () => {
							deviceCollectionAborted = true;
						});
						resolveDeviceCollection = resolve;
					}),
			})
			.catch(() => undefined);

		const pending = client.query(queryOpt).catch(() => undefined);
		await purgeExpiredOwnerWorkspace(client, "owner-a");
		expect(abortedDuringExpiry).toBe(true);
		expect(tagCapabilityAborted).toBe(true);
		expect(deviceCollectionAborted).toBe(true);

		// Even when the underlying fetches still resolve after expiry cleanup,
		// neither TanStack Query cache nor localStorage snapshot may be repopulated.
		resolveSlowFetch(workspaceAnswer(syntheticArchiveA));
		resolveTagCapability({ supported: true });
		resolveDeviceCollection(syntheticArchiveA.inventory.hosts ?? []);
		await Promise.all([pending, pendingTagCapability, pendingDeviceCollection]);
		expect(client.getQueryData(queryOpt.queryKey)).toBeUndefined();
		expect(
			client.getQueryCache().find({ queryKey: queryOpt.queryKey }),
		).toBeUndefined();
		for (const key of allOwnerAKeys) {
			expect(client.getQueryData(key)).toBeUndefined();
			expect(client.getQueryCache().find({ queryKey: key })).toBeUndefined();
		}
		for (const key of otherOwnerKeys) {
			expect(client.getQueryData(key)).toEqual({ scopedTo: "owner-b" });
		}
		expect(readPrivateOfflineSnapshot()).toBeNull();
		expect(
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY),
		).toBeNull();

		// Sign-out via clearBrowserPush also blocks late in-flight read from populating cache or snapshot.
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a-signout",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: futureSessionExpiry(),
		});
		let resolveSignOutFetch!: (response: Response) => void;
		globalThis.fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveSignOutFetch = resolve;
				}),
		) as typeof fetch;
		const signOutClient = new QueryClient();
		const signOutPending = signOutClient
			.query(workspaceSnapshotQuery("owner-a"))
			.catch(() => undefined);
		await clearBrowserPush();
		const lateAnswer = resolveSignOutFetch;
		// Asked once more, the hub no longer knows the session.
		globalThis.fetch = vi.fn(
			async () => new Response(null, { status: 401 }),
		) as typeof fetch;
		lateAnswer(workspaceAnswer(syntheticArchiveA));
		await signOutPending;
		expect(
			signOutClient.getQueryData(workspaceSnapshotQuery("owner-a").queryKey),
		).toBeUndefined();
		expect(readPrivateOfflineSnapshot()).toBeNull();

		// Account switch A -> B race
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: futureSessionExpiry(),
		});
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-a"),
				syntheticArchiveA,
			),
		).toBe(true);

		const inflightTokenA = beginPrivateSnapshotRead("owner-a");
		setActiveSnapshotOwner({
			userId: "owner-b",
			sessionId: "sess-b",
			organizationId: "home",
			ownerName: "Owner B",
			sessionExpiresAt: futureSessionExpiry(),
		});
		expect(readPrivateOfflineSnapshot()).toBeNull();

		expect(savePrivateOfflineSnapshot(inflightTokenA, syntheticArchiveA)).toBe(
			false,
		);
		expect(readPrivateOfflineSnapshot()).toBeNull();

		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-b"),
				syntheticArchiveB,
			),
		).toBe(true);
		expect(readPrivateOfflineSnapshot()?.userId).toBe("owner-b");
		expect(readPrivateOfflineSnapshot()?.inventory.hosts?.[0]?.name).toBe(
			"Beta NAS",
		);

		// Sample switch race (keepOwner: true)
		const preSampleToken = beginPrivateSnapshotRead("owner-b");
		clearPrivateOfflineSnapshot({ keepOwner: true });
		expect(readPrivateOfflineSnapshot()).toBeNull();
		expect(savePrivateOfflineSnapshot(preSampleToken, syntheticArchiveB)).toBe(
			false,
		);
		expect(readPrivateOfflineSnapshot()).toBeNull();

		// Returning from sample starts a new read token that succeeds.
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-b"),
				syntheticArchiveB,
			),
		).toBe(true);
		expect(readPrivateOfflineSnapshot()?.userId).toBe("owner-b");

		// 401 session expiry clears snapshot immediately
		globalThis.fetch = vi.fn(
			async () => new Response(null, { status: 401 }),
		) as typeof fetch;
		await expect(
			new QueryClient().query(workspaceSnapshotQuery("owner-b")),
		).rejects.toBeInstanceOf(WorkspaceUnauthorizedError);
		expect(readPrivateOfflineSnapshot()).toBeNull();
	});

	it("formats human-readable stale timestamps", () => {
		const now = Date.parse("2026-12-27T08:30:00.000Z");
		const fiveMinutesAgo = "2026-12-27T08:25:00.000Z";
		const formatted = formatSnapshotTimestamp(fiveMinutesAgo, now);
		expect(formatted.relative).toBe("5 minutes ago");
		expect(formatted.label).toContain("5 minutes ago");
	});
});

describe("T240 cross-tab sign-out and account-switch races", () => {
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalFetch = globalThis.fetch;
	let windowListeners: Map<string, Set<(event?: unknown) => void>>;

	beforeEach(() => {
		windowListeners = new Map();
		Object.defineProperty(globalThis, "window", {
			value: {
				dispatchEvent: vi.fn(),
				localStorage: createMemoryStorage(),
				location: { hash: "" },
				setTimeout: globalThis.setTimeout,
				clearTimeout: globalThis.clearTimeout,
				addEventListener: (
					type: string,
					listener: (event?: unknown) => void,
				) => {
					const listeners = windowListeners.get(type) ?? new Set();
					listeners.add(listener);
					windowListeners.set(type, listeners);
				},
				removeEventListener: (
					type: string,
					listener: (event?: unknown) => void,
				) => {
					windowListeners.get(type)?.delete(listener);
				},
			},
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, "document", {
			value: {
				readyState: "complete",
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			},
			configurable: true,
			writable: true,
		});
		resetOfflineSnapshotStateForTests();
		setOnlineStatusForTests(true);
		pwaAuth.current = null;
		pwaAuth.refetch.mockClear();
	});

	afterEach(() => {
		setOnlineStatusForTests(undefined);
		resetOfflineSnapshotStateForTests();
		globalThis.fetch = originalFetch;
		Object.defineProperty(globalThis, "window", {
			value: originalWindow,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, "document", {
			value: originalDocument,
			configurable: true,
			writable: true,
		});
	});

	function fireWindow(type: string, event?: unknown) {
		for (const listener of [...(windowListeners.get(type) ?? [])]) {
			listener(event);
		}
	}

	it("keeps the owner bound after a foreign storage clear so the next read can be saved", async () => {
		pwaAuth.current = {
			user: {
				id: "owner-a",
				name: "Owner A",
				isAnonymous: false,
				role: "admin",
			},
			session: { id: "sess-a", expiresAt: futureSessionExpiry() },
			access: {
				canManageUsers: true,
				organization: { id: "home", canManage: true },
			},
		};
		const tree = await mountManager(new QueryClient());
		try {
			const pending = beginPrivateSnapshotRead("owner-a");
			await act(async () => {
				fireWindow("storage", {
					key: PRIVATE_OFFLINE_SNAPSHOT_KEY,
					newValue: null,
				});
			});

			expect(getActiveSnapshotOwner()?.sessionId).toBe("sess-a");
			expect(isPrivateSnapshotReadCurrent(pending)).toBe(false);
			expect(savePrivateOfflineSnapshot(pending, syntheticArchiveA)).toBe(
				false,
			);
			await act(async () => {
				expect(
					savePrivateOfflineSnapshot(
						beginPrivateSnapshotRead("owner-a"),
						syntheticArchiveA,
					),
				).toBe(true);
			});
		} finally {
			await act(async () => tree.unmount());
		}
	});

	it("blocks a late save after another tab signs out before any snapshot exists", async () => {
		pwaAuth.current = {
			user: {
				id: "owner-a",
				name: "Owner A",
				isAnonymous: false,
				role: "admin",
			},
			session: { id: "sess-a", expiresAt: futureSessionExpiry() },
			access: {
				canManageUsers: true,
				organization: { id: "home", canManage: true },
			},
		};
		const client = new QueryClient();
		const queryKey = ["providers", "owner-a"] as const;
		client.setQueryData(queryKey, [{ id: "provider-a" }]);
		const tree = await mountManager(client);
		try {
			const pending = beginPrivateSnapshotRead("owner-a");
			await act(async () => {
				window.localStorage.setItem(
					PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY,
					"remote-signout",
				);
				fireWindow("storage", {
					key: PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY,
					newValue: "remote-signout",
				});
			});

			expect(
				window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY),
			).toBeNull();
			// The session check of this tab decides whether its screen closes.
			expect(getActiveSnapshotOwner()?.sessionId).toBe("sess-a");
			expect(isPrivateSnapshotReadCurrent(pending)).toBe(false);
			expect(savePrivateOfflineSnapshot(pending, syntheticArchiveA)).toBe(
				false,
			);
		} finally {
			await act(async () => tree.unmount());
		}
	});

	it("keeps owner binding and allows a new read after a failed local sign-out", () => {
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: futureSessionExpiry(),
		});
		const pending = beginPrivateSnapshotRead("owner-a");
		markPrivateOfflineSignOut();

		expect(getActiveSnapshotOwner()?.sessionId).toBe("sess-a");
		expect(isPrivateSnapshotReadCurrent(pending)).toBe(false);
		expect(savePrivateOfflineSnapshot(pending, syntheticArchiveA)).toBe(false);
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-a"),
				syntheticArchiveA,
			),
		).toBe(true);
	});

	const app = (client: QueryClient, withReads = false) => (
		<QueryClientProvider client={client}>
			<div>
				{withReads && <WorkspaceProbe />}
				<PwaManager />
			</div>
		</QueryClientProvider>
	);

	async function mountManager(client: QueryClient, withReads = false) {
		let tree: ReactTestRenderer | undefined;
		await act(async () => {
			tree = create(app(client, withReads));
		});
		if (!tree) throw new Error("PwaManager did not mount");
		return tree;
	}

	const account = (
		id: string,
		admin: boolean,
		session: string,
		ms: number,
		organization = "home",
	) => ({
		user: {
			id,
			name: id,
			isAnonymous: false,
			role: admin ? "admin" : "user",
		},
		session: {
			id: session,
			expiresAt: new Date(Date.now() + ms).toISOString(),
		},
		access: {
			canManageUsers: admin,
			organization: { id: organization, canManage: admin },
		},
	});

	describe.each([
		["admin", true],
		["member", false],
	])("%s who is allowed to read", (_role, admin) => {
		const week = 7 * 24 * 60 * 60_000;
		let client: QueryClient;
		let tree: ReactTestRenderer;
		const screen = () =>
			tree.root.findByProps({ "data-workspace": true }).children[0];
		async function become(next: typeof pwaAuth.current) {
			pwaAuth.current = next;
			await act(async () => {
				tree.update(app(client, true));
			});
			for (let tries = 0; screen() === "loading" && tries < 100; tries++)
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 10));
				});
		}
		beforeEach(async () => {
			globalThis.fetch = vi.fn(async () =>
				workspaceAnswer(syntheticArchiveA),
			) as typeof fetch;
			client = new QueryClient();
		});
		afterEach(async () => {
			await act(async () => tree.unmount());
			client.clear();
		});

		it("opens the workspace at the first try after an earlier sign-out", async () => {
			markPrivateOfflineSignOut();
			tree = await mountManager(client, true);
			expect(screen()).toBe("sign-in");
			await become(account("user-a", admin, "s1", week));
			expect(screen()).toBe("open");
			expect(readPrivateOfflineSnapshot()?.userId).toBe(
				admin ? "user-a" : undefined,
			);

			markPrivateOfflineSignOut();
			await become(null);
			expect(screen()).toBe("sign-in");
			await become(account("user-b", admin, "s2", week));
			expect(screen()).toBe("open");
		});

		it("closes the screen at the session's end and opens it after signing in again", async () => {
			tree = await mountManager(client, true);
			await become(account("user-a", admin, "s1", 200));
			expect(screen()).toBe("open");
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 250));
			});
			expect(screen()).toBe("expired");
			expect(
				client.getQueryData(workspaceSnapshotQuery("user-a").queryKey),
			).toBeUndefined();
			expect(readPrivateOfflineSnapshot()).toBeNull();
			// Another tab may have extended it, so the hub is asked.
			expect(pwaAuth.refetch).toHaveBeenCalled();

			await become(account("user-a", admin, "s1", week));
			expect(screen()).toBe("open");
			await become(account("user-a", admin, "s2", week));
			expect(screen()).toBe("open");
		});

		it("stays open when another tab's sign-out failed", async () => {
			tree = await mountManager(client, true);
			await become(account("user-a", admin, "s1", week));
			await act(async () => {
				window.localStorage.setItem(PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY, "x");
				fireWindow("storage", {
					key: PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY,
					newValue: "x",
				});
			});
			expect(screen()).toBe("open");
			await act(async () => {
				await client.invalidateQueries();
			});
			expect(screen()).toBe("open");
			expect(readPrivateOfflineSnapshot()?.userId).toBe(
				admin ? "user-a" : undefined,
			);
		});
	});

	it("clears only the 24-hour snapshot cap while preserving the live session workspace", async () => {
		const now = Date.parse("2026-12-27T10:00:00.000Z");
		vi.useFakeTimers();
		vi.setSystemTime(now);
		Object.defineProperty(window, "setTimeout", {
			value: globalThis.setTimeout,
		});
		Object.defineProperty(window, "clearTimeout", {
			value: globalThis.clearTimeout,
		});
		pwaAuth.current = {
			user: {
				id: "owner-a",
				name: "Owner A",
				isAnonymous: false,
				role: "admin",
			},
			session: {
				id: "sess-a",
				expiresAt: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
			},
			access: {
				canManageUsers: true,
				organization: { id: "home", canManage: true },
			},
		};
		const client = new QueryClient();
		const query = workspaceSnapshotQuery("owner-a");
		client.setQueryData(query.queryKey, {
			userId: "owner-a",
			organizationId: "home",
			archive: syntheticArchiveA,
		});
		let tree: ReactTestRenderer | undefined;
		try {
			tree = await mountManager(client);
			expect(readPrivateOfflineSnapshot()).not.toBeNull();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(MAX_OFFLINE_SNAPSHOT_AGE_MS + 1);
			});

			expect(readPrivateOfflineSnapshot()).toBeNull();
			expect(client.getQueryData(query.queryKey)).toEqual({
				userId: "owner-a",
				organizationId: "home",
				archive: syntheticArchiveA,
			});
			expect(getActiveSnapshotOwner()?.sessionId).toBe("sess-a");
			await act(async () => {
				expect(
					savePrivateOfflineSnapshot(
						beginPrivateSnapshotRead("owner-a"),
						syntheticArchiveA,
						new Date(Date.now()).toISOString(),
					),
				).toBe(true);
			});
		} finally {
			if (tree) await act(async () => tree?.unmount());
			vi.useRealTimers();
		}
	});

	it("expires a member session without a page interaction and removes member queries", async () => {
		const now = Date.parse("2026-12-27T10:00:00.000Z");
		vi.useFakeTimers();
		vi.setSystemTime(now);
		Object.defineProperty(window, "setTimeout", {
			value: globalThis.setTimeout,
		});
		Object.defineProperty(window, "clearTimeout", {
			value: globalThis.clearTimeout,
		});
		pwaAuth.current = {
			user: {
				id: "member-a",
				name: "Member A",
				isAnonymous: false,
				role: "user",
			},
			session: {
				id: "sess-member-a",
				expiresAt: new Date(now + 1_000).toISOString(),
			},
			access: {
				canManageUsers: false,
				organization: { id: "home", canManage: false },
			},
		};
		const client = new QueryClient();
		const query = workspaceSnapshotQuery("member-a");
		client.setQueryData(query.queryKey, {
			userId: "member-a",
			organizationId: "home",
			archive: syntheticArchiveA,
		});
		let tree: ReactTestRenderer | undefined;
		try {
			tree = await mountManager(client);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_001);
			});

			expect(client.getQueryData(query.queryKey)).toBeUndefined();
		} finally {
			if (tree) await act(async () => tree?.unmount());
			vi.useRealTimers();
		}
	});

	it("rejects a delayed workspace response after another tab signs out", async () => {
		pwaAuth.current = {
			user: {
				id: "owner-a",
				name: "Owner A",
				isAnonymous: false,
				role: "admin",
			},
			session: { id: "sess-a", expiresAt: futureSessionExpiry() },
			access: {
				canManageUsers: true,
				organization: { id: "home", canManage: true },
			},
		};
		const client = new QueryClient();
		const tree = await mountManager(client);
		let resolveRead!: (response: Response) => void;
		globalThis.fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveRead = resolve;
				}),
		) as typeof fetch;
		const query = workspaceSnapshotQuery("owner-a");
		const pending = client.query(query).catch(() => undefined);

		try {
			await act(async () => {
				window.localStorage.removeItem(PRIVATE_OFFLINE_SNAPSHOT_KEY);
				fireWindow("storage", {
					key: PRIVATE_OFFLINE_SNAPSHOT_KEY,
					newValue: null,
				});
				globalThis.fetch = vi.fn(
					async () => new Response(null, { status: 401 }),
				) as typeof fetch;
				resolveRead(workspaceAnswer(syntheticArchiveA));
				await pending;
			});

			expect(client.getQueryData(query.queryKey)).toBeUndefined();
			expect(readPrivateOfflineSnapshot()).toBeNull();
		} finally {
			await act(async () => tree.unmount());
		}
	});

	describe("the same person in the same session", () => {
		const week = 7 * 24 * 60 * 60_000;
		const mine = (organization: string, manages = true) =>
			account("owner-a", manages, "sess-a", week, organization);
		const query = workspaceSnapshotQuery("owner-a");
		let client: QueryClient;
		let tree: ReactTestRenderer;
		const stored = () =>
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY);
		async function become(next: typeof pwaAuth.current) {
			pwaAuth.current = next;
			await act(async () => {
				tree.update(app(client));
			});
		}
		const privateKeys = ownerPrivateQueryKeys("owner-a");

		beforeEach(async () => {
			client = new QueryClient();
			for (const key of privateKeys)
				client.setQueryData(key, { scopedTo: "home" });
			client.setQueryData(query.queryKey, {
				userId: "owner-a",
				organizationId: "home",
				archive: syntheticArchiveA,
			});
			client.setQueryData(["scene-control", "owner-b"], "kept");
			pwaAuth.current = mine("home");
			tree = await mountManager(client);
			expect(readPrivateOfflineSnapshot()?.organizationId).toBe("home");
		});
		afterEach(async () => {
			await act(async () => tree.unmount());
			client.clear();
		});

		it.each([
			["switches organization", () => mine("cabin")],
			[
				"is removed from the organization",
				() => ({
					...mine("home"),
					access: { canManageUsers: false, organization: null },
				}),
			],
			["no longer manages the organization", () => mine("home", false)],
		])("%s: every private query and the offline copy go", async (_, next) => {
			const saves = vi.spyOn(window.localStorage, "setItem");
			await become(next());
			for (const key of privateKeys)
				expect(client.getQueryData(key), key.join()).toBeUndefined();
			expect(client.getQueryData(["scene-control", "owner-b"])).toBe("kept");
			expect(stored()).toBeNull();
			expect(saves).not.toHaveBeenCalled();
		});

		it("saves the new organization's records only after the old ones are gone", async () => {
			let answerLate!: (response: Response) => void;
			globalThis.fetch = vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						answerLate = resolve;
					}),
			) as typeof fetch;
			const late = client
				.query({ ...query, staleTime: 0 })
				.catch(() => undefined);
			await become(mine("cabin"));
			answerLate(workspaceAnswer(syntheticArchiveA));
			await late;
			expect(client.getQueryData(query.queryKey)).toBeUndefined();
			expect(stored()).toBeNull();

			globalThis.fetch = vi.fn(async () =>
				workspaceAnswer(syntheticArchiveB, "cabin"),
			) as typeof fetch;
			await act(async () => {
				await client.query(query);
			});
			expect(readPrivateOfflineSnapshot()).toMatchObject({
				organizationId: "cabin",
				inventory: { hosts: [{ name: "Beta NAS" }] },
			});
			expect(stored()).not.toContain("Alpha NAS");
		});

		it("keeps everything when only the session's end moves", async () => {
			await become(account("owner-a", true, "sess-a", 2 * week));
			expect(client.getQueryData(["scene-control", "owner-a"])).toEqual({
				scopedTo: "home",
			});
			expect(readPrivateOfflineSnapshot()?.organizationId).toBe("home");
		});

		it("refuses an answer from an organization this page does not show yet", async () => {
			globalThis.fetch = vi.fn(async () =>
				workspaceAnswer(syntheticArchiveB, "cabin"),
			) as typeof fetch;
			await expect(
				client.query({ ...query, staleTime: 0 }),
			).rejects.toBeInstanceOf(OrganizationChangedError);
			expect(window.dispatchEvent).toHaveBeenCalledTimes(1);
			expect(fetch).toHaveBeenCalledTimes(1);
			await expect(requestKnowledge("?format=export")).rejects.toBeInstanceOf(
				OrganizationChangedError,
			);
			expect(client.getQueryData(query.queryKey)).toMatchObject({
				organizationId: "home",
				archive: syntheticArchiveA,
			});
			expect(stored()).not.toContain("Beta NAS");
		});

		it.each([
			["cabin"],
			[undefined],
		])("never saves cached records labelled %s", async (organizationId) => {
			await act(async () => {
				client.setQueryData(query.queryKey, {
					userId: "owner-a",
					organizationId,
					archive: syntheticArchiveB,
				});
			});
			expect(stored()).not.toContain("Beta NAS");
		});

		it("does not take over a copy another tab saved for another organization", async () => {
			const other = JSON.stringify({
				...JSON.parse(stored() ?? "{}"),
				organizationId: "cabin",
			});
			await act(async () => {
				window.localStorage.setItem(PRIVATE_OFFLINE_SNAPSHOT_KEY, other);
				fireWindow("storage", {
					key: PRIVATE_OFFLINE_SNAPSHOT_KEY,
					newValue: other,
				});
			});
			expect(readPrivateOfflineSnapshot()).toBeNull();
			expect(stored()).toBe(other);
			// A page that opens in another organization than the stored copy's removes it.
			resetOwnerOnly();
			expect(stored()).toBeNull();
		});

		/** What a new page load does with the copy it finds. */
		function resetOwnerOnly() {
			const found = stored() ?? "";
			resetOfflineSnapshotStateForTests();
			window.localStorage.setItem(PRIVATE_OFFLINE_SNAPSHOT_KEY, found);
			setActiveSnapshotOwner({
				userId: "owner-a",
				sessionId: "sess-a",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: futureSessionExpiry(),
			});
		}
	});

	it("completes owner B pending read after owner A archive removal", async () => {
		const client = new QueryClient();
		const archiveA = workspaceSnapshotQuery("owner-a");
		client.setQueryData(archiveA.queryKey, {
			userId: "owner-a",
			organizationId: "home",
			archive: syntheticArchiveA,
		});
		pwaAuth.current = {
			user: {
				id: "owner-b",
				name: "Owner B",
				isAnonymous: false,
				role: "admin",
			},
			session: { id: "sess-b", expiresAt: futureSessionExpiry() },
			access: {
				canManageUsers: true,
				organization: { id: "home", canManage: true },
			},
		};
		const tree = await mountManager(client);
		let resolveRead!: (response: Response) => void;
		globalThis.fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveRead = resolve;
				}),
		) as typeof fetch;
		const archiveB = workspaceSnapshotQuery("owner-b");
		const pending = client.query(archiveB).catch(() => undefined);

		try {
			await act(async () => {
				client.removeQueries({ queryKey: archiveA.queryKey });
			});
			await act(async () => {
				resolveRead(workspaceAnswer(syntheticArchiveB));
				await pending;
			});

			expect(client.getQueryData(archiveB.queryKey)).toEqual({
				userId: "owner-b",
				organizationId: "home",
				archive: syntheticArchiveB,
			});
			expect(readPrivateOfflineSnapshot()?.userId).toBe("owner-b");
		} finally {
			await act(async () => tree.unmount());
		}
	});
});

describe("T240 static offline fallback page (public/offline-workspace.js) auth, expiry & isolation", () => {
	const originalWindow = globalThis.window;

	beforeEach(() => {
		const storage = createMemoryStorage();
		Object.defineProperty(globalThis, "window", {
			value: {
				localStorage: storage,
				location: { hash: "" },
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			},
			configurable: true,
			writable: true,
		});
		resetOfflineSnapshotStateForTests();
	});

	afterEach(() => {
		resetOfflineSnapshotStateForTests();
		Object.defineProperty(globalThis, "window", {
			value: originalWindow,
			configurable: true,
			writable: true,
		});
	});

	it("renders valid unexpired owner snapshot on offline fallback and tears down immediately when Better Auth session expires offline", () => {
		const t0 = Date.parse("2026-12-27T10:00:00.000Z");
		let clock = t0;
		const sessionExpiry = new Date(t0 + 60_000).toISOString();

		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-a",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: sessionExpiry,
			},
			t0,
		);
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-a"),
				syntheticArchiveA,
				new Date(t0).toISOString(),
				t0,
			),
		).toBe(true);

		const fallback = runStaticOfflineFallback({
			storage: window.localStorage,
			now: () => clock,
		});
		expect(fallback.root.textContent).toContain("Last-known owner workspace");
		expect(fallback.root.textContent).toContain("Alpha NAS");
		expect(fallback.root.textContent).toContain("Alpha backup verification");

		// Better Auth session expires while the device remains offline.
		clock = t0 + 61_000;
		fallback.fireTimers();

		// Storage is purged and DOM immediately tears down to clean expired fallback with zero leakage.
		expect(
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY),
		).toBeNull();
		expect(fallback.root.textContent).toContain("The bridge is offline.");
		expect(fallback.root.textContent).toContain(
			"expired with your session and has been cleared",
		);
		expect(fallback.root.textContent).not.toContain("Alpha NAS");
		expect(fallback.root.textContent).not.toContain(
			"Alpha backup verification",
		);
	});

	it("explains that a 24-hour snapshot cap expired while the session remains active", () => {
		const now = Date.parse("2026-12-27T10:00:00.000Z");
		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-a",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
			},
			now,
		);
		expect(
			savePrivateOfflineSnapshot(
				beginPrivateSnapshotRead("owner-a"),
				syntheticArchiveA,
				new Date(now).toISOString(),
				now,
			),
		).toBe(true);

		const fallback = runStaticOfflineFallback({
			storage: window.localStorage,
			now: () => now + MAX_OFFLINE_SNAPSHOT_AGE_MS + 1,
		});
		expect(fallback.root.textContent).toContain("24-hour");
		expect(fallback.root.textContent).toContain("snapshot");
		expect(fallback.root.textContent).not.toContain("session expired");
		expect(
			fallback.root.findAll(
				(node) =>
					node.getAttribute("data-offline-fallback-reason") ===
					"snapshot-expired",
			).length,
		).toBe(1);
	});

	it("sanitizes legacy notes and gateway forwards before static offline render", () => {
		const now = Date.now();
		const legacy = {
			version: 1,
			role: "owner",
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			capturedAt: new Date(now).toISOString(),
			sessionExpiresAt: futureSessionExpiry(),
			expiresAt: new Date(now + 60_000).toISOString(),
			inventory: {
				...syntheticArchiveA.inventory,
				network: {
					...syntheticArchiveA.inventory.network,
					gateway: {
						...syntheticArchiveA.inventory.network?.gateway,
						portForwards: [
							{ external: 443, target: "192.0.2.42:443", service: "Plex" },
						],
					},
				},
			},
			facts: syntheticArchiveA.facts,
		};
		window.localStorage.setItem(
			PRIVATE_OFFLINE_SNAPSHOT_KEY,
			JSON.stringify(legacy),
		);

		const fallback = runStaticOfflineFallback({
			storage: window.localStorage,
			now: () => now,
		});
		const stored =
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY) ?? "";
		expect(fallback.root.textContent).toContain(
			syntheticArchiveA.facts[0]?.summary,
		);
		expect(fallback.root.textContent).not.toContain(
			syntheticArchiveA.facts[0]?.content,
		);
		expect(stored).not.toContain('"portForwards"');
		expect(stored).toContain(
			`"content":"${syntheticArchiveA.facts[0]?.summary}"`,
		);
		expect(stored).not.toContain(syntheticArchiveA.facts[0]?.content ?? "");
	});

	it("refuses and purges an already-expired session snapshot on cold offline load", () => {
		const t0 = Date.parse("2026-12-27T10:00:00.000Z");
		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-a",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: new Date(t0 + 30_000).toISOString(),
			},
			t0,
		);
		savePrivateOfflineSnapshot(
			beginPrivateSnapshotRead("owner-a"),
			syntheticArchiveA,
			new Date(t0).toISOString(),
			t0,
		);

		// Reopen offline after Better Auth session expired (no network 401 possible).
		const afterExpiry = t0 + 45_000;
		const fallback = runStaticOfflineFallback({
			storage: window.localStorage,
			now: () => afterExpiry,
		});
		expect(
			window.localStorage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY),
		).toBeNull();
		expect(fallback.root.textContent).not.toContain("Alpha NAS");
		expect(fallback.root.textContent).not.toContain(
			"Alpha backup verification",
		);
		const desc = fallback.root.findAll(
			(n) =>
				n.getAttribute("data-offline-fallback-reason") === "session-expired",
		);
		expect(desc.length).toBe(1);
	});

	it("enforces identical rejection rules between PWA app and static offline page for non-owner, missing expiry, and tampered records", () => {
		const now = Date.parse("2026-12-27T10:00:00.000Z");
		const validBase = {
			version: 1,
			role: "owner",
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			capturedAt: new Date(now - 10_000).toISOString(),
			sessionExpiresAt: new Date(now + 60_000).toISOString(),
			expiresAt: new Date(now + 60_000).toISOString(),
			inventory: syntheticArchiveA.inventory,
			facts: syntheticArchiveA.facts,
		};

		const badPayloads = [
			// Missing sessionExpiresAt / expiresAt (legacy unauthenticated snapshot)
			{ ...validBase, sessionExpiresAt: undefined, expiresAt: undefined },
			// Non-owner / member role
			{ ...validBase, role: "member" },
			// Missing sessionId
			{ ...validBase, sessionId: "" },
			// Saved before snapshots named their organization, or without a usable one
			{ ...validBase, organizationId: undefined },
			{ ...validBase, organizationId: " " },
			// Tampered expiresAt extending past Better Auth sessionExpiresAt
			{
				...validBase,
				expiresAt: new Date(now + 120_000).toISOString(),
			},
			// Tampered expiresAt extending past 24h cap
			{
				...validBase,
				sessionExpiresAt: new Date(now + 48 * 3600_000).toISOString(),
				expiresAt: new Date(now + 36 * 3600_000).toISOString(),
			},
			// Forged future capturedAt beyond clock skew
			{
				...validBase,
				capturedAt: new Date(now + 30 * 60_000).toISOString(),
			},
		];

		for (const payload of badPayloads) {
			const raw = JSON.stringify(payload);
			expect(validatePrivateOfflineSnapshot(raw, now).ok).toBe(false);

			const storage = createMemoryStorage();
			storage.setItem(PRIVATE_OFFLINE_SNAPSHOT_KEY, raw);
			const fallback = runStaticOfflineFallback({ storage, now: () => now });
			expect(storage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY)).toBeNull();
			expect(fallback.root.textContent).not.toContain("Alpha NAS");
			expect(fallback.root.textContent).not.toContain(
				"Alpha backup verification",
			);
		}
	});

	it("closes the static offline page when another organization's snapshot replaces its own", () => {
		const now = Date.parse("2026-12-27T10:00:00.000Z");
		const save = (organizationId: string, archive: KnowledgeArchive) => {
			setActiveSnapshotOwner(
				{
					userId: "owner-a",
					sessionId: "sess-a",
					organizationId,
					ownerName: "Owner A",
					sessionExpiresAt: new Date(now + 60 * 60_000).toISOString(),
				},
				now,
			);
			expect(
				savePrivateOfflineSnapshot(
					beginPrivateSnapshotRead("owner-a"),
					archive,
					new Date(now).toISOString(),
					now,
				),
			).toBe(true);
		};
		save("home", syntheticArchiveA);
		const fallback = runStaticOfflineFallback({
			storage: window.localStorage,
			now: () => now,
		});
		expect(fallback.root.textContent).toContain("Alpha NAS");
		save("cabin", syntheticArchiveB);
		fallback.fireWindow("focus");
		expect(fallback.root.textContent).not.toContain("Alpha NAS");
	});

	it("clears static offline fallback immediately on sign-out and isolates cross-account switches", () => {
		const now = Date.parse("2026-12-27T10:00:00.000Z");
		setActiveSnapshotOwner(
			{
				userId: "owner-a",
				sessionId: "sess-a",
				organizationId: "home",
				ownerName: "Owner A",
				sessionExpiresAt: new Date(now + 60 * 60_000).toISOString(),
			},
			now,
		);
		savePrivateOfflineSnapshot(
			beginPrivateSnapshotRead("owner-a"),
			syntheticArchiveA,
			new Date(now).toISOString(),
			now,
		);

		const fallback = runStaticOfflineFallback({
			storage: window.localStorage,
			now: () => now,
		});
		expect(fallback.root.textContent).toContain("Alpha NAS");

		// Sign-out in another tab removes localStorage and fires storage event.
		clearPrivateOfflineSnapshot();
		fallback.fireWindow("storage", { key: PRIVATE_OFFLINE_SNAPSHOT_KEY });
		expect(fallback.root.textContent).not.toContain("Alpha NAS");
		expect(fallback.root.textContent).toContain(
			"No private workspace snapshot is saved on this device",
		);

		// Cross-account switch to Owner B replaces snapshot; Owner A never appears.
		setActiveSnapshotOwner(
			{
				userId: "owner-b",
				sessionId: "sess-b",
				organizationId: "home",
				ownerName: "Owner B",
				sessionExpiresAt: new Date(now + 60 * 60_000).toISOString(),
			},
			now,
		);
		savePrivateOfflineSnapshot(
			beginPrivateSnapshotRead("owner-b"),
			syntheticArchiveB,
			new Date(now).toISOString(),
			now,
		);
		fallback.fireWindow("storage", { key: PRIVATE_OFFLINE_SNAPSHOT_KEY });
		expect(fallback.root.textContent).toContain("Beta NAS");
		expect(fallback.root.textContent).not.toContain("Alpha NAS");
	});
});

describe("T240 offline write suppression (transport + UI)", () => {
	const originalWindow = globalThis.window;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		Object.defineProperty(globalThis, "window", {
			value: {
				localStorage: createMemoryStorage(),
				location: { hash: "" },
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			},
			configurable: true,
			writable: true,
		});
		resetOfflineSnapshotStateForTests();
		setOnlineStatusForTests(false);
	});

	afterEach(() => {
		setOnlineStatusForTests(undefined);
		resetOfflineSnapshotStateForTests();
		globalThis.fetch = originalFetch;
		Object.defineProperty(globalThis, "window", {
			value: originalWindow,
			configurable: true,
			writable: true,
		});
	});

	it("blocks every client mutation helper while offline without issuing fetch", async () => {
		const fetchSpy = vi.fn();
		globalThis.fetch = fetchSpy as typeof fetch;

		await expect(
			sessionRequest("/api/actions", { action: "kb_save", input: {} }),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			sessionRequest("/api/providers", { action: "poll", id: "dns-1" }),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			sessionRequest("/api/routines", { action: "run" }),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			sessionRequest("/api/ai/settings", { provider: "ollama" }),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			sessionRequest("/api/setup?proxy", { answer: "yes" }),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			requestKnowledge("", JSON.stringify({ action: "confirm", slug: "x" })),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			savePushEvents("https://push.example.test/sub", ["service-status"]),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);
		await expect(
			sendTestPush("https://push.example.test/sub"),
		).rejects.toBeInstanceOf(OfflineWriteBlockedError);

		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("renders disabled write controls and offline read-only notices across network, media, setup, provider, AI, KB, and push views", () => {
		setActiveSnapshotOwner({
			userId: "owner-a",
			sessionId: "sess-a",
			organizationId: "home",
			ownerName: "Owner A",
			sessionExpiresAt: futureSessionExpiry(),
		});
		savePrivateOfflineSnapshot(
			beginPrivateSnapshotRead("owner-a"),
			syntheticArchiveA,
		);

		const routeHtml = render(
			<RouteSetup
				inventory={dxp8800Inventory}
				providers={syntheticProviders}
				connectionsBusy={false}
				connectionsFailed={false}
				sample={false}
				isAdmin
				onReloadConnections={async () => {}}
				onManageConnections={() => {}}
				onCompleted={async () => {}}
				onUnauthorized={() => {}}
				onClose={() => {}}
			/>,
		);
		expect(routeHtml).toContain("Offline · Read-only");
		expect(routeHtml).toContain("<fieldset disabled");

		const dxpHost = dxp8800Inventory.hosts?.[0];
		expect(dxpHost).toBeDefined();
		if (!dxpHost) return;
		const tagHtml = render(
			<TailscaleTagging
				host={dxpHost}
				userId="owner-a"
				providers={syntheticProviders}
				connectionsBusy={false}
				connectionsFailed={false}
				sample={false}
				isAdmin
				onReloadConnections={async () => {}}
				onManageConnections={() => {}}
				onUnauthorized={() => {}}
				onClose={() => {}}
			/>,
		);
		expect(tagHtml).toContain("Offline · Read-only");

		const netProfileHtml = render(
			<NetworkProfileSetup
				onSaved={async () => {}}
				onUnauthorized={() => {}}
			/>,
		);
		expect(netProfileHtml).toContain("Offline · Read-only");
		expect(netProfileHtml).toMatch(
			/<button[^>]*disabled=""[^>]*>Review network profile/,
		);

		const addDeviceHtml = render(
			<AddDevice
				inventory={dxp8800Inventory}
				sample={false}
				onSaved={async () => {}}
				onView={() => {}}
				onOverview={() => {}}
				onCancel={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
		expect(addDeviceHtml).toContain("<fieldset disabled");

		const addServiceHtml = render(
			<AddService
				inventory={dxp8800Inventory}
				sample={false}
				onSaved={async () => {}}
				onView={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
		expect(addServiceHtml).toContain("<fieldset disabled");

		const mediaRequestsHtml = render(
			<MediaRequests
				userId="owner-a"
				onUnauthorized={() => {}}
				openDownloads={() => {}}
			/>,
		);
		expect(mediaRequestsHtml).toContain("Offline · Read-only");

		const downloadsHtml = render(
			<DownloadsView
				model={{
					providers: [],
					sample: false,
					busy: false,
					failed: false,
					notice: "",
					isAdmin: true,
				}}
				userId="owner-a"
				onUnauthorized={() => {}}
				inspect={() => {}}
				onOpenRequests={() => {}}
			/>,
		);
		expect(downloadsHtml).toContain("Offline · Read-only");

		const connectionsHtml = render(
			<Connections
				model={{
					userId: "owner-a",
					sample: false,
					isAdmin: true,
					providers: syntheticProviders,
					canSave: true,
					signInOrigin: undefined,
					busy: true,
					failed: false,
					notice: "",
					change: async () => false,
					load: async () => {},
				}}
			/>,
		);
		expect(connectionsHtml).toContain("Offline · Read-only");
		expect(connectionsHtml).toMatch(
			/disabled=""[^>]*aria-label="[^"]*Synthetic DNS"/,
		);

		const providerSettingsHtml = render(
			<ProviderSettings
				userId="owner-a"
				settings={{
					provider: "ollama",
					model: "llama3.2",
					source: "saved",
					ollamaOrigin: "http://127.0.0.1:11434",
					cloudContextAllowed: false,
					canSaveKey: true,
					keys: { anthropic: "none", openai: "none", gemini: "none" },
					recent: [],
					lastCheck: null,
					lastMcpRead: null,
					reasoning: null,
				}}
				onSave={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
		expect(providerSettingsHtml).toContain("Offline · Read-only");
		expect(providerSettingsHtml).toMatch(/disabled=""[^>]*type="submit"/);

		const askBarHtml = render(
			<HubAssistantBar
				context={buildAssistantContext({
					page: "overview",
					access: { sample: false, signedIn: true, isAdmin: true },
				})}
				manualActions={[]}
				setupPaths={[]}
				sample={false}
				signedIn
				onAsk={() => {}}
				onDraftHandoff={() => {}}
				onRunAction={() => {}}
				onSetupPath={() => {}}
			/>,
		);
		expect(askBarHtml).toContain('aria-label="Ask Ancharr is offline"');
		expect(askBarHtml).toMatch(
			/<button[^>]*class="ask-launcher-open"[^>]*disabled=""/,
		);

		const kbHtml = render(
			<KnowledgeExplorer
				archive={syntheticArchiveA}
				sample={false}
				canManage
				onArchive={() => {}}
				onUnauthorized={() => {}}
			/>,
		);
		expect(kbHtml).toContain("Offline · Read-only");
		expect(kbHtml).toContain("Alpha backup verification");
		expect(kbHtml).toMatch(/disabled=""[^>]*aria-expanded="false"/);

		const pushHtml = render(<PushSettings />);
		expect(pushHtml).toContain("Offline · Read-only");

		const alphaHost = syntheticArchiveA.inventory.hosts?.[0];
		expect(alphaHost).toBeDefined();
		if (!alphaHost) return;
		const detailHtml = render(
			<DeviceDetail
				host={alphaHost}
				requestedId="nas-alpha"
				from="devices"
				inventory={syntheticArchiveA.inventory}
				facts={syntheticArchiveA.facts}
				sample={false}
				isAdmin
				onBack={() => {}}
				onSelectService={() => {}}
				inspect={() => {}}
				onAddService={() => {}}
				onSetupRoute={() => {}}
				onTagNas={() => {}}
				onNetwork={() => {}}
				onContainers={() => {}}
				onNotifications={() => {}}
			/>,
		);
		expect(detailHtml).toContain("Alpha NAS");
		expect(detailHtml).toContain("Offline · Read-only");
		expect(detailHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*Add service/);
	});
});
