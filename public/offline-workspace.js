(() => {
	const SNAPSHOT_KEY = "ancharr.privateOfflineSnapshot.v1";
	const MAX_OFFLINE_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
	const MAX_OFFLINE_CLOCK_SKEW_MS = 5 * 60 * 1000;
	const MAX_TIMER_MS = 2_147_483_647;
	const WARNING_RE =
		/degraded|removed|failed|offline|fault|critical|unhealthy|^\s*warning\s*$/i;
	const DISABLED_WRITE_ACTIONS = [
		"Add device (offline)",
		"Add service (offline)",
		"Set up private route (offline)",
		"Review media requests (offline)",
		"Control downloads (offline)",
		"Manage providers (offline)",
		"Run Hub AI or approvals (offline)",
	];

	function isRecord(value) {
		return value !== null && typeof value === "object" && !Array.isArray(value);
	}

	function clearSnapshot() {
		try {
			window.localStorage.removeItem(SNAPSHOT_KEY);
		} catch {
			// Ignore unavailable storage.
		}
	}

	/**
	 * Shared local authorization and expiry rule.
	 * Must stay identical to `validatePrivateOfflineSnapshot` in `src/lib/offline-snapshot.ts`.
	 */
	function validateSnapshot(raw, now = Date.now()) {
		if (!raw) return { ok: false, reason: "missing" };
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return { ok: false, reason: "invalid" };
		}
		if (
			!isRecord(parsed) ||
			parsed.version !== 1 ||
			parsed.role !== "owner" ||
			typeof parsed.userId !== "string" ||
			!parsed.userId.trim() ||
			typeof parsed.sessionId !== "string" ||
			!parsed.sessionId.trim() ||
			// Copies from before organizations were named in them could be any organization's.
			typeof parsed.organizationId !== "string" ||
			!parsed.organizationId.trim() ||
			typeof parsed.ownerName !== "string" ||
			typeof parsed.capturedAt !== "string" ||
			typeof parsed.sessionExpiresAt !== "string" ||
			typeof parsed.expiresAt !== "string" ||
			!isRecord(parsed.inventory) ||
			!Array.isArray(parsed.facts)
		) {
			return { ok: false, reason: "invalid" };
		}

		const capturedMs = Date.parse(parsed.capturedAt);
		const sessionExpiresMs = Date.parse(parsed.sessionExpiresAt);
		const expiresMs = Date.parse(parsed.expiresAt);
		if (
			!Number.isFinite(capturedMs) ||
			!Number.isFinite(sessionExpiresMs) ||
			!Number.isFinite(expiresMs)
		) {
			return { ok: false, reason: "invalid" };
		}
		if (capturedMs > now + MAX_OFFLINE_CLOCK_SKEW_MS) {
			return { ok: false, reason: "invalid" };
		}
		if (
			expiresMs > sessionExpiresMs ||
			expiresMs > capturedMs + MAX_OFFLINE_SNAPSHOT_AGE_MS
		) {
			return { ok: false, reason: "invalid" };
		}
		if (sessionExpiresMs <= now) {
			return { ok: false, reason: "session-expired" };
		}
		if (expiresMs <= now) {
			return { ok: false, reason: "snapshot-expired" };
		}
		return { ok: true, snapshot: parsed, expiresMs };
	}

	function readAuthorizedSnapshot(now = Date.now()) {
		let raw = null;
		try {
			raw = window.localStorage.getItem(SNAPSHOT_KEY);
		} catch {
			return { ok: false, reason: "missing" };
		}
		const result = validateSnapshot(raw, now);
		if (!result.ok && raw !== null) {
			clearSnapshot();
		}
		if (!result.ok) return result;
		const inventory = { ...result.snapshot.inventory };
		const network = inventory.network;
		if (network?.gateway) {
			const gateway = { ...network.gateway };
			delete gateway.portForwards;
			inventory.network = { ...network, gateway };
		}
		const snapshot = {
			...result.snapshot,
			inventory,
			facts: result.snapshot.facts.map((fact) => ({
				...fact,
				content: fact.summary || "",
			})),
		};
		const sanitizedRaw = JSON.stringify(snapshot);
		if (sanitizedRaw !== raw) {
			try {
				window.localStorage.setItem(SNAPSHOT_KEY, sanitizedRaw);
			} catch {
				// Render the sanitized copy when storage is unavailable.
			}
		}
		return { ...result, snapshot };
	}

	function formatTimestamp(iso) {
		const parsed = Date.parse(iso);
		if (Number.isNaN(parsed)) return { absolute: "Unknown time", relative: "" };
		const date = new Date(parsed);
		const absolute = date.toLocaleString([], {
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
		});
		const diffMs = Math.max(0, Date.now() - parsed);
		const diffMin = Math.floor(diffMs / 60000);
		let relative = "just now";
		if (diffMin >= 1 && diffMin < 60) {
			relative = `${diffMin} ${diffMin === 1 ? "minute" : "minutes"} ago`;
		} else if (diffMin >= 60) {
			const diffHr = Math.floor(diffMin / 60);
			if (diffHr < 24) {
				relative = `${diffHr} ${diffHr === 1 ? "hour" : "hours"} ago`;
			} else {
				const diffDays = Math.floor(diffHr / 24);
				relative = `${diffDays} ${diffDays === 1 ? "day" : "days"} ago`;
			}
		}
		return { absolute, relative };
	}

	function needsAttention(host) {
		if (!isRecord(host)) return false;
		if (WARNING_RE.test(String(host.status || ""))) return true;
		if (
			Array.isArray(host.volumes) &&
			host.volumes.some((v) => WARNING_RE.test(String(v?.state || "")))
		) {
			return true;
		}
		if (
			Array.isArray(host.drives) &&
			host.drives.some((d) => WARNING_RE.test(String(d?.status || "")))
		) {
			return true;
		}
		return false;
	}

	function el(tag, attrs, ...children) {
		const node = document.createElement(tag);
		if (attrs) {
			for (const [key, value] of Object.entries(attrs)) {
				if (value === undefined || value === null || value === false) continue;
				if (key === "className") node.className = String(value);
				else if (key === "disabled") node.disabled = Boolean(value);
				else if (key.startsWith("on") && typeof value === "function") {
					node.addEventListener(key.slice(2).toLowerCase(), value);
				} else {
					node.setAttribute(key, String(value));
				}
			}
		}
		for (const child of children) {
			if (child === undefined || child === null || child === false) continue;
			if (typeof child === "string" || typeof child === "number") {
				node.appendChild(document.createTextNode(String(child)));
			} else {
				node.appendChild(child);
			}
		}
		return node;
	}

	function initialRoute() {
		const pathMatch = /^\/devices\/([^/?#]+)/.exec(window.location.pathname);
		if (pathMatch) {
			return {
				tab: "devices",
				deviceId: decodeURIComponent(pathMatch[1]),
			};
		}
		const hash = window.location.hash
			.replace(/^#/, "")
			.split("?")[0]
			.toLowerCase();
		if (
			hash === "devices" ||
			hash === "services" ||
			hash === "network" ||
			hash === "knowledge"
		) {
			return { tab: hash, deviceId: null };
		}
		return { tab: "overview", deviceId: null };
	}

	async function tryReconnect(statusNode) {
		if (!navigator.onLine) {
			if (statusNode) {
				statusNode.textContent =
					"Still offline. Check your connection and try again.";
			}
			return;
		}
		if (statusNode) {
			statusNode.textContent = "Connection restored. Reopening your hub…";
		}
		try {
			const res = await fetch("/api/health", {
				method: "GET",
				cache: "no-store",
				credentials: "same-origin",
			});
			if (res.ok) {
				window.location.reload();
				return;
			}
		} catch {
			// Fall through to reload or offline message.
		}
		if (navigator.onLine) {
			window.location.reload();
		} else if (statusNode) {
			statusNode.textContent =
				"Still offline. Check your connection and try again.";
		}
	}

	function renderFallback(root, reason = "missing") {
		root.className = "fallback-shell";
		root.textContent = "";
		const sessionExpired = reason === "session-expired";
		const snapshotExpired = reason === "snapshot-expired";
		const status = el(
			"p",
			{
				id: "status",
				className: "status",
				role: "status",
				"aria-live": "polite",
			},
			sessionExpired
				? "Your session expired while offline. Reconnect and sign in again."
				: snapshotExpired
					? "Your 24-hour offline snapshot expired. Your session may still be active; reconnect to refresh it."
					: "Reconnect to continue to your hub.",
		);
		const retry = el(
			"button",
			{
				id: "retry",
				className: "primary",
				type: "button",
				onClick: () => void tryReconnect(status),
			},
			"Try again",
		);
		root.append(
			el("img", { src: "/brand/ancharr-logo-inverse.svg", alt: "Ancharr" }),
			el("p", { className: "eyebrow" }, "Offline shell"),
			el("h1", null, "The bridge is offline."),
			el(
				"p",
				{
					className: "description",
					"data-offline-fallback-reason": reason,
				},
				sessionExpired
					? "Your saved offline snapshot expired with your session and has been cleared. Reconnect and sign in again to view your workspace."
					: snapshotExpired
						? "Your saved offline snapshot reached its 24-hour limit and was cleared. Your session has not been confirmed expired. Reconnect to refresh the workspace."
						: "Ancharr cannot reach your hub. No private workspace snapshot is saved on this device. Reconnect to sign in to your hub.",
			),
			retry,
			status,
		);
		return { status, teardown: () => {} };
	}

	function renderWorkspace(root, snapshot, expiresMs, onExpired) {
		const inventory = snapshot.inventory || {};
		const hosts = Array.isArray(inventory.hosts) ? inventory.hosts : [];
		const services = Array.isArray(inventory.services)
			? inventory.services
			: [];
		const links = Array.isArray(inventory.links) ? inventory.links : [];
		const facts = Array.isArray(snapshot.facts) ? snapshot.facts : [];
		const warnings = hosts.filter(needsAttention);
		const state = {
			...initialRoute(),
			query: "",
		};
		let disposed = false;

		const status = el(
			"p",
			{
				id: "status",
				className: "caption",
				role: "status",
				"aria-live": "polite",
			},
			"Offline read-only mode active. No changes can be sent until connectivity returns.",
		);

		function checkStillAuthorized() {
			if (disposed) return false;
			if (Date.now() >= expiresMs) {
				clearSnapshot();
				disposed = true;
				onExpired(
					Date.now() >= Date.parse(snapshot.sessionExpiresAt)
						? "session-expired"
						: "snapshot-expired",
				);
				return false;
			}
			const latest = readAuthorizedSnapshot();
			if (
				!latest.ok ||
				latest.snapshot.userId !== snapshot.userId ||
				latest.snapshot.sessionId !== snapshot.sessionId ||
				latest.snapshot.organizationId !== snapshot.organizationId
			) {
				disposed = true;
				onExpired(latest.ok ? "missing" : latest.reason);
				return false;
			}
			return true;
		}

		function setView(tab, deviceId = null) {
			if (!checkStillAuthorized()) return;
			state.tab = tab;
			state.deviceId = deviceId;
			if (!deviceId && window.location.hash !== `#${tab}`) {
				try {
					window.history.replaceState(null, "", `/#${tab}`);
				} catch {
					// Ignore restricted history state.
				}
			}
			draw();
		}

		function renderDeviceDetail(host) {
			const hostServices = services.filter((s) => s.host === host.id);
			const section = el("section", { className: "card" });
			section.append(
				el(
					"div",
					{ className: "topbar" },
					el(
						"div",
						null,
						el("p", { className: "eyebrow" }, "Device snapshot"),
						el("h2", null, host.name),
						el(
							"p",
							{ className: "caption" },
							[host.role, host.ip, host.os].filter(Boolean).join(" · "),
						),
					),
					el(
						"button",
						{
							type: "button",
							className: "secondary",
							onClick: () => setView("devices", null),
						},
						"All devices",
					),
				),
			);

			if (host.status || host.statusNote) {
				section.append(
					el(
						"p",
						{ className: "muted" },
						`Status: ${host.status || "Recorded"}${host.statusNote ? ` — ${host.statusNote}` : ""}`,
					),
				);
			}

			if (Array.isArray(host.volumes) && host.volumes.length) {
				const volumeList = el("ul", { className: "list" });
				for (const volume of host.volumes) {
					volumeList.append(
						el(
							"li",
							{ className: "row" },
							el("strong", null, volume.name),
							el(
								"span",
								{ className: "caption" },
								[volume.raid, volume.capacity, volume.state]
									.filter(Boolean)
									.join(" · "),
							),
						),
					);
				}
				section.append(el("h3", null, "Volumes"), volumeList);
			}

			if (Array.isArray(host.drives) && host.drives.length) {
				const bayGrid = el("div", { className: "bays" });
				for (const drive of host.drives) {
					bayGrid.append(
						el(
							"div",
							{ className: "bay" },
							el("strong", null, `Bay ${drive.bay}`),
							el(
								"span",
								{ className: "caption" },
								[drive.model, drive.size].filter(Boolean).join(" · ") ||
									"Recorded drive",
							),
							el(
								"span",
								{ className: "caption" },
								[drive.pool, drive.status].filter(Boolean).join(" · ") ||
									"Saved status",
							),
						),
					);
				}
				section.append(el("h3", null, "Drive bays"), bayGrid);
			}

			if (hostServices.length) {
				const svcList = el("ul", { className: "list" });
				for (const svc of hostServices) {
					svcList.append(
						el(
							"li",
							{ className: "row" },
							el(
								"div",
								null,
								el("strong", null, svc.name),
								el(
									"p",
									{ className: "caption" },
									`${svc.category} · ${svc.ip}:${svc.port}${svc.domain ? ` · ${svc.domain}` : ""}`,
								),
							),
							el("span", { className: "chip" }, svc.container || "Service"),
						),
					);
				}
				section.append(el("h3", null, "Recorded services"), svcList);
			}

			return section;
		}

		function renderOverview() {
			const container = el("div", {
				className: "workspace",
				style: "padding:0",
			});
			container.append(
				el(
					"section",
					{ className: "grid", "aria-label": "Last-known counts" },
					el(
						"div",
						{ className: "card" },
						el("span", { className: "caption" }, "Devices"),
						el("span", { className: "stat-value" }, hosts.length),
					),
					el(
						"div",
						{ className: "card" },
						el("span", { className: "caption" }, "Services"),
						el("span", { className: "stat-value" }, services.length),
					),
					el(
						"div",
						{ className: "card" },
						el("span", { className: "caption" }, "Knowledge notes"),
						el("span", { className: "stat-value" }, facts.length),
					),
					el(
						"div",
						{ className: "card" },
						el("span", { className: "caption" }, "Needs attention"),
						el("span", { className: "stat-value" }, warnings.length),
					),
				),
			);

			const devicesCard = el("section", { className: "card" });
			devicesCard.append(
				el(
					"div",
					{ className: "topbar" },
					el("h2", null, "Saved owner inventory"),
					el(
						"button",
						{
							type: "button",
							className: "secondary",
							onClick: () => setView("devices"),
						},
						"View all devices",
					),
				),
			);
			if (!hosts.length) {
				devicesCard.append(
					el(
						"p",
						{ className: "caption" },
						"No devices recorded in this snapshot.",
					),
				);
			} else {
				const list = el("ul", { className: "list" });
				for (const host of hosts.slice(0, 6)) {
					list.append(
						el(
							"li",
							null,
							el(
								"button",
								{
									type: "button",
									className: "row row-btn",
									onClick: () => setView("devices", host.id),
								},
								el(
									"div",
									null,
									el("strong", null, host.name),
									el("p", { className: "caption" }, `${host.role} · ${host.ip}`),
								),
								el(
									"span",
									{
										className: needsAttention(host) ? "badge" : "badge ok",
									},
									host.status || "Recorded",
								),
							),
						),
					);
				}
				devicesCard.append(list);
			}
			container.append(devicesCard);

			const kbCard = el("section", { className: "card" });
			kbCard.append(
				el(
					"div",
					{ className: "topbar" },
					el("h2", null, "Knowledge base summaries"),
					el(
						"button",
						{
							type: "button",
							className: "secondary",
							onClick: () => setView("knowledge"),
						},
						"Browse knowledge",
					),
				),
			);
			if (!facts.length) {
				kbCard.append(
					el(
						"p",
						{ className: "caption" },
						"No knowledge notes saved in this snapshot.",
					),
				);
			} else {
				const list = el("ul", { className: "list" });
				for (const fact of facts.slice(0, 5)) {
					list.append(
						el(
							"li",
							{ className: "row" },
							el(
								"div",
								null,
								el("strong", null, fact.title),
								el("p", { className: "caption" }, fact.summary),
							),
							el("span", { className: "chip" }, fact.category),
						),
					);
				}
				kbCard.append(list);
			}
			container.append(kbCard);
			return container;
		}

		function renderDevices() {
			if (state.deviceId) {
				const found = hosts.find((h) => h.id === state.deviceId);
				if (found) return renderDeviceDetail(found);
			}
			const card = el("section", { className: "card" });
			card.append(el("h2", null, `Devices (${hosts.length})`));
			if (!hosts.length) {
				card.append(
					el(
						"p",
						{ className: "caption" },
						"No devices recorded in this snapshot.",
					),
				);
				return card;
			}
			const list = el("ul", { className: "list" });
			for (const host of hosts) {
				list.append(
					el(
						"li",
						null,
						el(
							"button",
							{
								type: "button",
								className: "row row-btn",
								onClick: () => setView("devices", host.id),
							},
							el(
								"div",
								null,
								el("strong", null, host.name),
								el(
									"p",
									{ className: "caption" },
									[host.role, host.ip, host.os].filter(Boolean).join(" · "),
								),
							),
							el(
								"span",
								{ className: needsAttention(host) ? "badge" : "badge ok" },
								host.status || "Recorded",
							),
						),
					),
				);
			}
			card.append(list);
			return card;
		}

		function renderServices() {
			const card = el("section", { className: "card" });
			card.append(el("h2", null, `Services (${services.length})`));
			if (!services.length) {
				card.append(
					el(
						"p",
						{ className: "caption" },
						"No services recorded in this snapshot.",
					),
				);
				return card;
			}
			const list = el("ul", { className: "list" });
			for (const svc of services) {
				list.append(
					el(
						"li",
						{ className: "row" },
						el(
							"div",
							null,
							el("strong", null, svc.name),
							el(
								"p",
								{ className: "caption" },
								`${svc.ip}:${svc.port}${svc.domain ? ` · ${svc.domain}` : ""}${svc.desc ? ` · ${svc.desc}` : ""}`,
							),
						),
						el(
							"div",
							{ className: "meta" },
							el("span", { className: "chip" }, svc.category),
							svc.host ? el("span", { className: "chip" }, svc.host) : null,
						),
					),
				);
			}
			card.append(list);
			return card;
		}

		function renderNetwork() {
			const card = el("section", { className: "card" });
			card.append(el("h2", null, "Network snapshot"));
			const net = inventory.network || {};
			const rows = [];
			if (inventory.domain) rows.push(["Private domain", inventory.domain]);
			if (net.subnet) rows.push(["Subnet", net.subnet]);
			if (net.gateway?.ip) {
				rows.push([
					"Gateway",
					[net.gateway.ip, net.gateway.device].filter(Boolean).join(" · "),
				]);
			}
			if (net.gateway?.dhcpPool) rows.push(["DHCP pool", net.gateway.dhcpPool]);
			if (net.dns?.primary) {
				rows.push([
					"DNS",
					[net.dns.primary, net.dns.provider].filter(Boolean).join(" · "),
				]);
			}
			if (net.dns?.wildcardTarget) {
				rows.push(["Proxy target", net.dns.wildcardTarget]);
			}
			if (!rows.length && !links.length) {
				card.append(
					el(
						"p",
						{ className: "caption" },
						"No network details recorded in this snapshot.",
					),
				);
				return card;
			}
			const list = el("ul", { className: "list" });
			for (const [label, value] of rows) {
				list.append(
					el(
						"li",
						{ className: "row" },
						el("span", { className: "caption" }, label),
						el("strong", null, value),
					),
				);
			}
			for (const link of links) {
				list.append(
					el(
						"li",
						{ className: "row" },
						el("strong", null, `${link.from} → ${link.to}`),
						el("span", { className: "chip" }, link.label),
					),
				);
			}
			card.append(list);
			return card;
		}

		function renderKnowledge() {
			const card = el("section", { className: "card" });
			card.append(el("h2", null, `Knowledge base (${facts.length})`));
			const input = el("input", {
				type: "search",
				className: "search",
				placeholder: "Filter saved knowledge notes…",
				"aria-label": "Filter saved knowledge notes",
				value: state.query,
				onInput: (event) => {
					if (!checkStillAuthorized()) return;
					state.query = event.target.value;
					draw();
				},
			});
			card.append(input);
			const needle = state.query.trim().toLowerCase();
			const filtered = needle
				? facts.filter((fact) =>
						[
							fact.title,
							fact.summary,
							fact.category,
							...(Array.isArray(fact.tags) ? fact.tags : []),
						]
							.join(" ")
							.toLowerCase()
							.includes(needle),
					)
				: facts;
			if (!filtered.length) {
				card.append(
					el(
						"p",
						{ className: "caption" },
						"No matching knowledge notes in this snapshot.",
					),
				);
				return card;
			}
			const list = el("ul", { className: "list" });
			for (const fact of filtered) {
				list.append(
					el(
						"li",
						{ className: "row", style: "display:grid;gap:8px" },
						el(
							"div",
							{ className: "topbar" },
							el("strong", null, fact.title),
							el(
								"div",
								{ className: "meta" },
								el("span", { className: "chip" }, fact.category),
								fact.confidence
									? el("span", { className: "chip" }, fact.confidence)
									: null,
							),
						),
						el("p", { className: "muted" }, fact.summary),
					),
				);
			}
			card.append(list);
			return card;
		}

		function draw() {
			if (disposed) return;
			const stamp = formatTimestamp(snapshot.capturedAt);
			root.className = "workspace";
			root.textContent = "";

			const topbar = el(
				"header",
				{ className: "topbar" },
				el(
					"div",
					{ className: "brand" },
					el("img", { src: "/brand/ancharr-logo-inverse.svg", alt: "Ancharr" }),
					el("span", { className: "badge" }, "Offline · Read-only"),
				),
				el(
					"div",
					{ className: "meta" },
					el(
						"span",
						{ className: "caption" },
						`${snapshot.ownerName}${inventory.domain ? ` · ${inventory.domain}` : ""}`,
					),
				),
			);

			const banner = el(
				"section",
				{
					className: "banner",
					"aria-label": "Offline snapshot status",
					"data-offline-snapshot": "true",
				},
				el(
					"div",
					{ className: "banner-copy" },
					el("h1", null, "Last-known owner workspace"),
					el(
						"p",
						null,
						"Saved snapshot from ",
						el(
							"time",
							{ datetime: snapshot.capturedAt },
							`${stamp.absolute} (${stamp.relative})`,
						),
						". Data may be out of date until connectivity returns.",
					),
					status,
				),
				el(
					"div",
					{ className: "banner-actions" },
					el(
						"button",
						{
							id: "retry",
							type: "button",
							className: "primary",
							onClick: () => void tryReconnect(status),
						},
						"Reconnect",
					),
					el(
						"button",
						{
							id: "clear-snapshot",
							type: "button",
							className: "secondary",
							onClick: () => {
								clearSnapshot();
								disposed = true;
								onExpired("missing");
							},
						},
						"Clear saved snapshot",
					),
				),
			);

			const nav = el(
				"nav",
				{ className: "tabs", "aria-label": "Offline workspace views" },
				...[
					["overview", "Overview"],
					["devices", `Devices (${hosts.length})`],
					["services", `Services (${services.length})`],
					["network", "Network"],
					["knowledge", `Knowledge (${facts.length})`],
				].map(([id, label]) =>
					el(
						"button",
						{
							type: "button",
							className: "tab",
							"aria-current": state.tab === id ? "page" : undefined,
							onClick: () => setView(id),
						},
						label,
					),
				),
			);

			let activeView;
			if (state.tab === "devices") activeView = renderDevices();
			else if (state.tab === "services") activeView = renderServices();
			else if (state.tab === "network") activeView = renderNetwork();
			else if (state.tab === "knowledge") activeView = renderKnowledge();
			else activeView = renderOverview();

			const writes = el(
				"section",
				{
					className: "card",
					"aria-label": "Disabled offline actions",
				},
				el("h2", null, "Changes disabled while offline"),
				el(
					"p",
					{ className: "caption" },
					"Network, media, setup, provider, AI, and approval changes are disabled until connectivity returns. No mutation requests are sent offline.",
				),
				el(
					"div",
					{ className: "write-grid" },
					...DISABLED_WRITE_ACTIONS.map((label) =>
						el(
							"button",
							{
								type: "button",
								className: "secondary",
								disabled: true,
								"aria-disabled": "true",
							},
							label,
						),
					),
				),
			);

			root.append(topbar, banner, nav, activeView, writes);
		}

		draw();

		const onHashChange = () => {
			if (!checkStillAuthorized()) return;
			const next = initialRoute();
			state.tab = next.tab;
			state.deviceId = next.deviceId;
			draw();
		};
		const onWake = () => {
			checkStillAuthorized();
		};
		const remaining = Math.max(0, expiresMs - Date.now());
		const timerId = window.setTimeout(
			onWake,
			Math.min(remaining, MAX_TIMER_MS),
		);
		window.addEventListener("hashchange", onHashChange);
		window.addEventListener("focus", onWake);
		document.addEventListener("visibilitychange", onWake);

		return {
			status,
			teardown: () => {
				disposed = true;
				window.clearTimeout(timerId);
				window.removeEventListener("hashchange", onHashChange);
				window.removeEventListener("focus", onWake);
				document.removeEventListener("visibilitychange", onWake);
			},
		};
	}

	function boot() {
		const root = document.getElementById("offline-root");
		if (!root) return;
		let current = { status: null, teardown: () => {} };

		function mount(result) {
			current.teardown();
			if (result.ok) {
				current = renderWorkspace(
					root,
					result.snapshot,
					result.expiresMs,
					(reason) => {
						mount({ ok: false, reason });
					},
				);
			} else {
				current = renderFallback(root, result.reason);
			}
		}

		mount(readAuthorizedSnapshot());

		window.addEventListener("online", () => {
			void tryReconnect(current.status);
		});
		window.addEventListener("storage", (event) => {
			if (event.key === null || event.key === SNAPSHOT_KEY) {
				mount(readAuthorizedSnapshot());
			}
		});
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", boot, { once: true });
	} else {
		boot();
	}
})();
