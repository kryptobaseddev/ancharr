import type { z } from "zod";
import type { routePreviewInputSchema } from "#/lib/actions/private-route.server";
import type { tailscaleTagPreviewInputSchema } from "#/lib/actions/tailscale-tag.server";
import type { Provider } from "#/lib/adapters/providers";
import type {
	DiscoveryResult,
	DiscoveryRun,
	UntrustedText,
} from "#/lib/discovery/types";

/** The parts of the knowledge snapshot the assessment reads; the full snapshot fits as it is. */
export interface TopologySnapshot {
	network: {
		domain: string;
		subnet: string;
		gatewayIp: string;
		dhcpPool: string | null;
		primaryDns: string | null;
		secondaryDns: string | null;
		wildcardTarget: string | null;
	} | null;
	hosts: {
		id: string;
		name: string;
		role: string;
		ip: string;
		aliasIps: string[];
		status: string;
		volumes: { id: string; name: string; raid: string; state: string }[];
		adminUrl?: string | null;
	}[];
	services: {
		id: string;
		name: string;
		hostId: string | null;
		ip: string;
		port: number;
		domain: string | null;
		url: string;
		probe: unknown;
		category?: string;
		containerName?: string | null;
	}[];
	links: { fromHostId: string; toHostId: string; linkType: string }[];
}

export interface TopologyInput {
	snapshot: TopologySnapshot;
	/** Saved connections with their latest readings, as listPublicProviders returns them. */
	connections: readonly Provider[];
	/** Without the run's scope and status, silence is never read as a finding. */
	discovery?: Pick<DiscoveryResult, "observations" | "candidates" | "leads"> & {
		run?: Pick<DiscoveryRun, "scope" | "status">;
	};
	now: Date;
}

export const topics = [
	"gateway",
	"dhcp",
	"dns",
	"split-dns",
	"route",
	"certificate",
	"tailscale",
	"address",
	"monitoring",
	"storage",
] as const;
export type Topic = (typeof topics)[number];

/**
 * observed: a reading or a scan shows it. inferred: concluded from observations, or from
 * something missing. recorded: only the knowledge base says so.
 */
export type Basis = "observed" | "inferred" | "recorded";

export interface TopologyEvidence {
	source: "knowledge" | "reading" | "discovery";
	/** Record id, "connection id/item id", or observation id. */
	ref: string;
	/** Fixed text, never network text. */
	text: string;
	at?: string;
}

export interface Conclusion {
	/** The same finding keeps its id across assessments. */
	id: string;
	topic: Topic;
	code: string;
	severity: "info" | "warning" | "problem";
	basis: Basis;
	/** 0..1 */
	confidence: number;
	/** Fixed text plus addresses and record ids. Names from the network are only in names. */
	summary: string;
	names: UntrustedText[];
	subject: {
		hostId?: string;
		serviceId?: string;
		connectionId?: string;
		ip?: string;
		port?: number;
	};
	evidence: TopologyEvidence[];
}

interface Proposal {
	basis: Basis;
	confidence: number;
	evidence: TopologyEvidence[];
}

export type LinkProposal = Proposal &
	(
		| {
				kind: "host-link";
				input: {
					fromHostId: string;
					toHostId: string;
					type: "network" | "storage" | "proxy" | "dns" | "vpn" | "media";
					label: string;
				};
		  }
		| { kind: "service-host"; serviceId: string; hostId: string }
	);

/**
 * One change to another system, as the preview input of an existing action. The preview adds
 * the revision; the owner adds the acknowledgement and the typed device name.
 */
export type FixProposal = {
	/**
	 * For display only, from readings that may be old: fixed text plus recorded names. The plan
	 * the owner approves uses the before and after of the action's own preview, never these.
	 */
	before: string[];
	after: string[];
	/**
	 * For a new proxied route: what it reuses, by name. The certificate is shown by a route that
	 * already uses it, because its own record can hold DNS provider passwords and is not read.
	 */
	protection?: { accessList: UntrustedText; certificateUsedBy: UntrustedText };
	/** One fixed line for the owner, such as that the app can run programs on its host. */
	note?: string;
	/** Ids of the conclusions this answers. */
	because: string[];
	basis: Basis;
} & (
	| {
			action: "provision_private_route";
			input: z.output<typeof routePreviewInputSchema>;
	  }
	| {
			action: "tag_tailscale_nas";
			input: z.output<typeof tailscaleTagPreviewInputSchema>;
	  }
);

/** Every external change together, for one approval. Nothing here has been executed. */
export interface FixPlan {
	items: FixProposal[];
	/** Changes that cannot be proposed yet, and what is missing. */
	unavailable: { target: string; reason: string }[];
	/** Services left without a proposed name, and whether that is on purpose or not known. */
	keptPrivate: { target: string; reason: string }[];
}
