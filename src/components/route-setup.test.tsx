import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { expect, it } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import {
	dxp8800Inventory as inventory,
	syntheticDnsProvider,
} from "./add-device.fixture";
import {
	RouteOutcome,
	RoutePlanReview,
	RoutePreviewReview,
	RouteSetup,
} from "./route-setup";
import {
	approvalCommand,
	parseApprovalResponse,
	parseRouteJobResponse,
	parseRoutePreviewResponse,
	previewCommand,
	provisionCommand,
	type RouteJob,
	type RoutePreview,
	routeErrorMessage,
	routeInputFromForm,
	routePreviewSchema,
	routeProxyProviders,
	routeTargets,
} from "./route-setup-plan";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function nodeText(node: ReactTestInstance): string {
	return node.children
		.map((child) => (typeof child === "string" ? child : nodeText(child)))
		.join(" ");
}

const providers: Provider[] = [
	{
		id: "dns-saved",
		driver: "technitium",
		name: "Private DNS",
		baseUrl: "https://192.0.2.11",
		updatedAt: "2026-01-01T00:00:00Z",
	},
	{
		id: "proxy-saved",
		driver: "npm",
		name: "Private proxy",
		baseUrl: "https://192.0.2.10",
		updatedAt: "2026-01-01T00:00:00Z",
	},
];
const preview: RoutePreview = {
	input: {
		targetType: "service",
		targetId: "plex",
		label: "media",
		dnsProviderId: "dns-saved",
		proxy: {
			providerId: "proxy-saved",
			accessListId: 2,
			certificateId: 7,
		},
	},
	fqdn: "media.lab.example",
	recordIp: "192.0.2.10",
	upstream: "http://192.0.2.42:32400",
	zone: "lab.example",
	dns: "create",
	proxy: "create",
	canApply: true,
	revision: "inventory-revision-3",
};
const job: RouteJob = {
	id: "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0a",
	planHash: "a".repeat(64),
	status: "pending",
	result: null,
	steps: [],
};

function render(element: ReactElement) {
	return renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			{element}
		</QueryClientProvider>,
	);
}

const setupProps = {
	inventory,
	providers,
	connectionsBusy: false,
	connectionsFailed: false,
	sample: false,
	isAdmin: true,
	onReloadConnections: async () => {},
	onManageConnections: () => {},
	onCompleted: async () => {},
	onUnauthorized: () => {},
	onClose: () => {},
};

it("offers only recorded targets and maps native form values to exact contract IDs", () => {
	const targets = routeTargets({
		...inventory,
		hosts: inventory.hosts?.map((host) =>
			host.id === "nas" ? { ...host, status: "unverified" } : host,
		),
	});
	expect(targets.map((target) => target.key)).toEqual([
		"host:nas",
		"service:caddy",
		"service:plex",
	]);
	const input = routeInputFromForm(
		{
			target: "service:plex",
			label: "media",
			dnsProviderId: "dns-saved",
			proxyEnabled: true,
			proxyProviderId: "proxy-saved",
			proxyDriver: "npm",
			accessListId: "2",
			certificateId: "7",
		},
		targets,
		providers,
	);
	expect(input).toEqual(preview.input);
	expect(previewCommand(input)).toEqual({ routePreview: preview.input });
	expect(provisionCommand(preview)).toEqual({
		action: "provision_private_route",
		input: { ...preview.input, revision: "inventory-revision-3" },
	});
	expect(approvalCommand(job)).toEqual({
		approve: job.id,
		planHash: job.planHash,
	});
});

it("omits proxy configuration when the optional route is off", () => {
	const input = routeInputFromForm(
		{
			target: "host:nas",
			label: "storage",
			dnsProviderId: "dns-saved",
			proxyEnabled: false,
			proxyProviderId: "",
			proxyDriver: "none",
			accessListId: "",
			certificateId: "",
		},
		routeTargets(inventory),
		[],
	);
	expect(input).toEqual({
		targetType: "host",
		targetId: "nas",
		label: "storage",
		dnsProviderId: "dns-saved",
	});
});

it("distinguishes stale previews, rejected approval, and unknown outcomes", () => {
	expect(
		routeErrorMessage("provision", new Response(null, { status: 409 })),
	).toContain("fresh preview");
	expect(
		routeErrorMessage("approve", new Response(null, { status: 409 })),
	).toContain("not confirmed");
	expect(
		routeErrorMessage("approve", new Response(null, { status: 422 })),
	).toContain("rejected approval");
	expect(routeErrorMessage("approve", new Error("offline"))).toContain(
		"Outcome unknown",
	);
	expect(routeErrorMessage("provision", new Error("offline"))).not.toContain(
		"Outcome unknown",
	);
});

it("renders native admin controls with saved connection names and no provider addresses", () => {
	const html = render(<RouteSetup {...setupProps} />);
	expect(html).toContain('id="route-target"');
	expect(html).toContain('id="route-label"');
	expect(html).toContain('id="route-dns"');
	expect(html).toContain("Private DNS · Technitium DNS");
	expect(html).toContain("Media NAS · Device · 192.0.2.42");
	expect(html).not.toContain("host:dxp8800");
	for (const provider of providers)
		expect(html).not.toContain(provider.baseUrl);
	expect(html).not.toContain('type="url"');
	expect(html).not.toContain("API token value");
	expect(html).toContain("Preview private route");
});

it("reports saved DNS conflicts and applies a free alternative with one tap", async () => {
	const dns = syntheticDnsProvider({
		items: [
			{
				id: "record:A:backup.lab.example:192.0.2.99",
				name: "backup.lab.example",
				kind: "dns",
				status: "active",
				detail: "192.0.2.99",
				labels: { type: "A" },
			},
		],
	});
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<QueryClientProvider client={new QueryClient()}>
				<RouteSetup
					{...setupProps}
					providers={[dns]}
					target={{ targetType: "service", targetId: "plex" }}
					label="backup"
				/>
			</QueryClientProvider>,
		);
	});
	if (!tree) throw new Error("Route Setup did not mount");
	const mounted = tree;
	const conflict = mounted.root.findAll(
		(node) => node.type === "p" && nodeText(node).includes("already in use by"),
	)[0];
	expect(nodeText(conflict)).toContain("Saved DNS reading · Private DNS · A");
	// A record may belong to the route being repaired, so the server's preview decides.
	const submit = mounted.root.findAll(
		(node) => node.type === "button" && node.props.type === "submit",
	)[0];
	expect(submit.props.disabled).toBeFalsy();
	const useSuggestion = mounted.root
		.findAll((node) => node.type === "button")
		.find((node) => /^\s*Use\s+plex\.lab\.example/.test(nodeText(node)));
	expect(useSuggestion).toBeDefined();
	act(() => useSuggestion?.props.onClick());
	const label = mounted.root.findAll(
		(node) => node.type === "input" && node.props.id === "route-label",
	)[0];
	expect(label.props.value).toBe("plex");
	expect(
		nodeText(
			mounted.root.findAll((node) => node.props.id === "route-label-status")[0],
		),
	).toContain("not in the KB or fresh saved DNS readings");
});

it("says when DNS availability is unknown instead of calling a name available", () => {
	const html = render(<RouteSetup {...setupProps} label="backup" />);
	expect(html).toContain("has no saved DNS reading");
	expect(html).toContain("Availability is unknown");
	expect(html).not.toContain("backup.lab.example is not in the KB");
});

it("keeps sample and member views behind the private admin guard", () => {
	for (const props of [
		{ sample: true, isAdmin: true },
		{ sample: false, isAdmin: false },
	]) {
		const html = render(<RouteSetup {...setupProps} {...props} />);
		expect(html).toContain("Administrator access required");
		expect(html).not.toContain('id="route-target"');
		expect(html).not.toContain("Preview private route");
	}
});

it("shows a conflict reason and a no-change private-IP fallback", () => {
	const conflict = {
		...preview,
		dns: "conflict" as const,
		canApply: false,
		reason: "media.lab.example already points to another record.",
	};
	const html = render(
		<RoutePreviewReview
			preview={conflict}
			targetName="Plex"
			targetIp="192.0.2.42"
			providers={providers}
			busy={false}
			onBack={() => {}}
			onBuild={() => {}}
			onKeepPrivateIp={() => {}}
		/>,
	);
	expect(html).toContain(conflict.reason);
	expect(html).toContain("Conflict · 192.0.2.10");
	expect(html).toContain("private IP 192.0.2.42");
	expect(html).toContain("applies no route changes");
	expect(html).toContain("Keep private IP only");
	expect(html).not.toContain("Build change plan");
});

it("reviews exact impact and undo before a separate explicit approval", () => {
	const html = render(
		<RoutePlanReview
			preview={preview}
			job={job}
			targetName="Plex"
			providers={providers}
			recordedDomain="plex.lab.example"
			busy={false}
			onApprove={() => {}}
			onBack={() => {}}
		/>,
	);
	expect(html).toContain("Exact plan · Approval required");
	expect(html).toContain("media.lab.example");
	expect(html).toContain("http://192.0.2.42:32400");
	expect(html).toContain("2 / 7");
	expect(html).toContain(job.id);
	expect(html).toContain(job.planHash);
	expect(html).toContain("Existing recorded domain");
	expect(html).toContain("plex.lab.example");
	expect(html).toContain("existing records are never overwritten");
	expect(html).toContain("Matching items stay");
	expect(html).toContain("exact manual");
	expect(html).toContain("Approve exact route changes");
});

it("claims only the confirmed job result, not health or public access", () => {
	const html = render(
		<RouteOutcome
			preview={preview}
			job={{
				...job,
				status: "succeeded",
				result: {
					targetType: "service",
					targetId: "plex",
					fqdn: preview.fqdn,
					recordIp: preview.recordIp,
					upstream: preview.upstream,
					zone: preview.zone,
					dns: "create",
					proxy: "create",
					outcome: "succeeded",
					guidance: "Route verified.",
					kbRecorded: true,
				},
			}}
			targetName="Plex"
			providers={providers}
			onClose={() => {}}
		/>,
	);
	expect(html).toContain("Private route change succeeded");
	expect(html).toContain("Confirmed status");
	expect(html).toContain("does not claim a health check or public access");
	const unknown = render(
		<RouteOutcome
			preview={preview}
			job={{ ...job, status: "unverified" }}
			targetName="Plex"
			providers={providers}
			onClose={() => {}}
		/>,
	);
	expect(unknown).toContain("Route outcome needs review");
	expect(unknown).toContain("did not confirm success");
	const receiptHtml = render(
		<RouteOutcome
			preview={preview}
			job={{
				...job,
				status: "succeeded",
				result: {
					targetType: "service",
					targetId: "plex",
					fqdn: preview.fqdn,
					recordIp: preview.recordIp,
					upstream: preview.upstream,
					zone: preview.zone,
					dns: "create",
					proxy: "create",
					outcome: "succeeded",
					guidance: "Route verified. To undo, delete only record A media.",
					kbRecorded: true,
				},
				steps: [
					{ name: "route.dns", status: "succeeded", resourceId: "dns-1" },
				],
			}}
			targetName="Plex"
			providers={providers}
			onClose={() => {}}
		/>,
	);
	expect(receiptHtml).toContain(
		"Route verified. To undo, delete only record A media.",
	);
	expect(receiptHtml).toContain("Route recorded");
	expect(receiptHtml).toContain("route.dns · succeeded");
	expect(receiptHtml).toContain("Private route change succeeded");
	// Inconsistent receipts never display success.
	for (const result of [
		{ outcome: "unverified", kbRecorded: true },
		{ outcome: "succeeded", kbRecorded: false },
	] as const) {
		const mixed = render(
			<RouteOutcome
				preview={preview}
				job={{
					...job,
					status: "succeeded",
					result: {
						targetType: "service",
						targetId: "plex",
						fqdn: preview.fqdn,
						recordIp: preview.recordIp,
						upstream: preview.upstream,
						zone: preview.zone,
						dns: "create",
						proxy: "create",
						guidance: "Check the record by hand.",
						...result,
					},
					steps: [],
				}}
				targetName="Plex"
				providers={providers}
				onClose={() => {}}
			/>,
		);
		expect(mixed).toContain("Route outcome needs review");
		expect(mixed).not.toContain("Private route change succeeded");
		expect(mixed).toContain("Check the record by hand.");
	}
	const missing = render(
		<RouteOutcome
			preview={preview}
			job={{ ...job, status: "succeeded", result: null, steps: [] }}
			targetName="Plex"
			providers={providers}
			onClose={() => {}}
		/>,
	);
	expect(missing).toContain("Route outcome needs review");
	expect(missing).toContain("no result or manual guidance");
});

/** Response bodies exactly as POST /api/actions serializes them (journal receipts included). */
const HASH = "a".repeat(64);
const JOB_ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const wirePreview = {
	preview: {
		input: {
			targetType: "service",
			targetId: "sonarr",
			label: "shows",
			dnsProviderId: "dns-1",
		},
		fqdn: "shows.lan.example.org",
		recordIp: "192.168.1.20",
		upstream: "http://192.168.1.20:8989",
		zone: "lan.example.org",
		dns: "create",
		proxy: "off",
		canApply: true,
		revision: "b".repeat(64),
	},
};
const receipt = (over: Record<string, unknown>) => ({
	job: {
		id: JOB_ID,
		action: "provision_private_route",
		version: 1,
		actor: "ui",
		target: "route:shows.lan.example.org",
		revision: "c".repeat(64),
		planHash: HASH,
		status: "pending",
		createdAt: "2026-12-21T09:00:00.000Z",
		expiresAt: "2026-12-21T09:05:00.000Z",
		input: { ...wirePreview.preview.input, revision: "b".repeat(64) },
		result: null,
		steps: [
			{
				id: 1,
				jobId: JOB_ID,
				name: "preview",
				status: "pending",
				resourceId: null,
				createdAt: "2026-12-21T09:00:00.000Z",
			},
		],
		...over,
	},
});

it("parses the real preview and job envelopes and binds approval to the reviewed plan", () => {
	expect(() => routePreviewSchema.parse(wirePreview)).toThrow();
	const preview = parseRoutePreviewResponse(wirePreview);
	expect(provisionCommand(preview)).toEqual({
		action: "provision_private_route",
		input: { ...wirePreview.preview.input, revision: "b".repeat(64) },
	});
	const pending = parseRouteJobResponse(receipt({}));
	expect(approvalCommand(pending)).toEqual({ approve: JOB_ID, planHash: HASH });
	const settled = receipt({
		status: "unverified",
		result: {
			targetType: "service",
			targetId: "sonarr",
			fqdn: "shows.lan.example.org",
			recordIp: "192.168.1.20",
			upstream: "http://192.168.1.20:8989",
			zone: "lan.example.org",
			dns: "create",
			proxy: "off",
			outcome: "unverified",
			guidance: "Outcome unknown. Ancharr will not retry this change.",
			kbRecorded: false,
		},
		steps: [
			...receipt({}).job.steps,
			{
				id: 4,
				jobId: JOB_ID,
				name: "route.dns",
				status: "unverified",
				resourceId:
					"technitium:lan.example.org/shows.lan.example.org/A/192.168.1.20",
				createdAt: "2026-12-21T09:01:00.000Z",
			},
		],
	});
	const done = parseApprovalResponse(settled, pending);
	expect(done.result).toMatchObject({
		kbRecorded: false,
		outcome: "unverified",
	});
	expect(done.steps.at(-1)?.name).toBe("route.dns");
	// Every step token the journal and driver actually write must parse.
	const realSteps = [
		["preview", "pending", null],
		["approval", "approved", null],
		["apply", "running", "route:shows.lan.example.org"],
		["route.recheck", "succeeded", null],
		[
			"route.dns",
			"succeeded",
			"technitium:lan.example.org/shows.lan.example.org/A/192.168.1.20",
		],
		["route.proxy", "succeeded", "npm-proxy-host:12"],
		["route.step", "unknown", null],
		["apply", "accepted", "route:shows.lan.example.org"],
		["verify", "succeeded", "route:shows.lan.example.org"],
	].map(([name, status, resourceId], id) => ({
		id,
		jobId: JOB_ID,
		name,
		status,
		resourceId,
		createdAt: "2026-12-21T09:01:00.000Z",
	}));
	expect(
		parseApprovalResponse(
			{ job: { ...settled.job, steps: realSteps } },
			pending,
		).steps,
	).toHaveLength(realSteps.length);
	// A maximum-length FQDN journaled as route:<fqdn> (259 chars) still parses; one more does not.
	const longName = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
	expect(longName).toHaveLength(253);
	const withTarget = (resourceId: string) => ({
		job: { ...settled.job, steps: [{ ...realSteps[2], resourceId }] },
	});
	expect(
		parseApprovalResponse(withTarget(`route:${longName}`), pending).steps[0]
			?.resourceId,
	).toBe(`route:${longName}`);
	expect(() =>
		parseApprovalResponse(withTarget(`route:${longName}e`), pending),
	).toThrow();
	expect(() =>
		parseApprovalResponse(receipt({ planHash: "d".repeat(64) }), pending),
	).toThrow();
	expect(() =>
		parseApprovalResponse(
			receipt({ id: "0f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b" }),
			pending,
		),
	).toThrow();
	expect(() => parseRouteJobResponse({ jobs: [] })).toThrow();
});

it("offers NPM and Caddy connections only at the recorded wildcard ingress", () => {
	const saved = (id: string, driver: string, baseUrl: string) =>
		({ id, driver, name: id, baseUrl, updatedAt: "" }) as never;
	const list = [
		saved("at-ingress", "npm", "http://192.168.1.8:81"),
		saved("elsewhere", "npm", "http://192.168.1.9:81"),
		saved("caddy-at-ingress", "caddy", "https://192.168.1.8:8443"),
		saved("caddy-elsewhere", "caddy", "https://192.168.1.9:8443"),
	];
	const withIngress = {
		network: { dns: { wildcardTarget: "192.168.1.8" } },
	} as never;
	expect(
		routeProxyProviders(list, withIngress).map((p: { id: string }) => p.id),
	).toEqual(["at-ingress", "caddy-at-ingress"]);
	expect(routeProxyProviders(list, {} as never)).toEqual([]);
});

it("selects Caddy without NPM-only IDs and previews only its saved provider ID", () => {
	const caddy: Provider = {
		id: "caddy-saved",
		driver: "caddy",
		name: "Private Caddy",
		baseUrl: "https://192.0.2.10:8443",
		updatedAt: "2026-01-01T00:00:00Z",
	};
	const caddyProviders = [...providers, caddy];
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<QueryClientProvider client={new QueryClient()}>
				<RouteSetup {...setupProps} providers={caddyProviders} />
			</QueryClientProvider>,
		);
	});
	if (!tree) throw new Error("Route Setup did not mount");
	const mounted = tree;
	const toggle = mounted.root.findAll(
		(node) => node.type === "input" && node.props.type === "checkbox",
	)[0];
	act(() => toggle.props.onChange({ target: { checked: true } }));
	const select = mounted.root.findByProps({ id: "route-proxy" });
	expect(nodeText(select)).toContain("Private Caddy");
	act(() => select.props.onChange({ target: { value: "caddy-saved" } }));
	expect(
		mounted.root.findAll((node) => node.props.id === "route-accessListId"),
	).toHaveLength(0);
	expect(
		mounted.root.findAll((node) => node.props.id === "route-certificateId"),
	).toHaveLength(0);
	expect(
		mounted.root.findAll(
			(node) =>
				node.type === "p" && nodeText(node).includes("owner-declared HTTPS"),
		),
	).toHaveLength(1);
	expect(nodeText(mounted.root)).not.toContain("caddy-admin-token");

	const input = routeInputFromForm(
		{
			target: "service:plex",
			label: "media",
			dnsProviderId: "dns-saved",
			proxyEnabled: true,
			proxyProviderId: caddy.id,
			proxyDriver: "caddy",
			accessListId: "",
			certificateId: "",
		},
		routeTargets(inventory),
		routeProxyProviders(caddyProviders, inventory),
	);
	expect(input.proxy).toEqual({ providerId: caddy.id });
	expect(previewCommand(input)).toEqual({ routePreview: input });
});
