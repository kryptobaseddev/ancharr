const CACHE_PREFIX = "ancharr-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v2`;
const OFFLINE_URL = "/offline.html";
const OFFLINE_SCRIPT_URL = "/offline-workspace.js";
const PUBLIC_ASSETS = [
	OFFLINE_URL,
	OFFLINE_SCRIPT_URL,
	"/manifest.webmanifest",
	"/favicon.svg",
	"/icon-192.png",
	"/icon-512.png",
	"/brand/ancharr-logo-inverse.svg",
	"/fonts/Inter-Latin.woff2",
];

self.addEventListener("install", (event) => {
	event.waitUntil(
		caches.open(CACHE_NAME).then((cache) => cache.addAll(PUBLIC_ASSETS)),
	);
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((names) =>
				Promise.all(
					names
						.filter(
							(name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME,
						)
						.map((name) => caches.delete(name)),
				),
			),
	);
});

async function keepOfflinePage() {
	const cache = await caches.open(CACHE_NAME);
	if (
		!(await cache.match(OFFLINE_URL)) ||
		!(await cache.match(OFFLINE_SCRIPT_URL))
	) {
		await cache.addAll(PUBLIC_ASSETS);
	}
}

function isNetworkOnlyPath(pathname) {
	return ["/api", "/_serverFn", "/mcp"].some(
		(path) => pathname === path || pathname.startsWith(`${path}/`),
	);
}

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") return;

	const url = new URL(request.url);
	if (url.origin !== self.location.origin || isNetworkOnlyPath(url.pathname)) {
		return;
	}

	if (request.mode === "navigate") {
		const answer = fetch(request);
		event.respondWith(
			answer.catch(async () => {
				const cache = await caches.open(CACHE_NAME);
				return (await cache.match(OFFLINE_URL)) || Response.error();
			}),
		);
		// A browser may clear the cache while this worker stays installed.
		event.waitUntil(answer.then(keepOfflinePage).catch(() => undefined));
		return;
	}

	if (url.search || !PUBLIC_ASSETS.includes(url.pathname)) return;

	event.respondWith(
		caches.open(CACHE_NAME).then(async (cache) => {
			return (await cache.match(url.pathname)) || fetch(request);
		}),
	);
});

function notificationPath(value) {
	if (typeof value !== "string" || !value.startsWith("/")) return "/";

	try {
		const url = new URL(value, self.location.origin);
		if (url.origin !== self.location.origin) return "/";
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return "/";
	}
}

/** "At 18:11: " in this device's own time, so a message that waited does not look new. */
function eventTime(value) {
	const at = new Date(typeof value === "string" ? value : Number.NaN);
	if (Number.isNaN(at.getTime())) return "";
	const time = at.toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
	});
	if (at.toDateString() === new Date().toDateString()) return `At ${time}: `;
	const day = at.toLocaleDateString([], { day: "numeric", month: "short" });
	return `On ${day} at ${time}: `;
}

self.addEventListener("push", (event) => {
	if (!event.data) return;

	let payload;
	try {
		payload = event.data.json();
	} catch {
		return;
	}

	if (
		!payload ||
		typeof payload.body !== "string" ||
		!payload.body.trim()
	) {
		return;
	}

	const title =
		typeof payload.title === "string" && payload.title.trim()
			? payload.title
			: "Ancharr";
	const url = notificationPath(payload.data?.url);
	event.waitUntil(
		self.registration.showNotification(title, {
			body: eventTime(payload.at) + payload.body,
			icon: "/icon-192.png",
			tag: typeof payload.tag === "string" ? payload.tag : undefined,
			data: { url },
		}),
	);
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = notificationPath(event.notification.data?.url);

	event.waitUntil(
		clients
			.matchAll({ type: "window", includeUncontrolled: true })
			.then(async (windowClients) => {
				const client = windowClients.find(
					(candidate) =>
						new URL(candidate.url).origin === self.location.origin,
				);
				if (client) {
					try {
						// navigate() rejects for a window this worker does not control.
						await client.navigate(url);
						return client.focus();
					} catch {}
				}
				return clients.openWindow(url);
			}),
	);
});
