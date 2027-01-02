// Every setting an owner can change in Ancharr's UI or API, and how an agent
// reaches it. "missing" means no agent tool exists yet; "owner only" means the 0.4.0 design
// reserves it for the owner (credentials, users and roles, agent keys, the AI provider, and
// anything that opens the hub to the internet). A tool marked uiOnly in the action registry
// can be proposed from the UI only, so it does not count as agent-operable. Tools marked hubOnly
// belong to the built-in assistant and never to an external MCP key.

export type CapabilityStatus =
	| { kind: "tool"; tool: string }
	| { kind: "ui-only"; tool: string }
	| { kind: "missing"; proposal: string }
	| { kind: "owner-only"; reason: string };

export interface CapabilityRow {
	area: string;
	setting: string;
	/** Endpoint and discriminator, or the UI control when it has no API of its own. */
	surface: string;
	status: CapabilityStatus;
}

const tool = (name: string): CapabilityStatus => ({ kind: "tool", tool: name });
const owner = (reason: string): CapabilityStatus => ({
	kind: "owner-only",
	reason,
});

const credential =
	"Credentials are entered by the owner on a secure card; the agent never sees them.";
const accounts = "Users, roles, sessions and sign-in methods are the owner's.";
const aiProvider =
	"The design reserves the AI provider and its key for the owner.";

export const capabilityMatrix: CapabilityRow[] = [
	// Connections
	{
		area: "Connections",
		setting: "Add or edit a connection (driver, name, address)",
		surface: "POST /api/providers action=save",
		status: tool("connection_save"),
	},
	{
		area: "Connections",
		setting: "Connection credential (identity, token)",
		surface: "POST /api/providers action=save identity/token",
		status: owner(credential),
	},
	{
		area: "Connections",
		setting: "Check a connection now",
		surface: "POST /api/providers action=poll",
		status: tool("connection_check"),
	},
	{
		area: "Connections",
		setting: "Delete a connection",
		surface: "POST /api/providers action=delete",
		status: tool("connection_delete_propose"),
	},
	{
		area: "Connections",
		setting: "Automatic check interval",
		surface: "POST /api/providers action=schedule",
		status: tool("connection_schedule"),
	},
	{
		area: "Connections",
		setting: "Let the assistant review Overseerr requests",
		surface: "POST /api/actions reviewAccess",
		status: owner("Grants the agent authority over another system."),
	},
	{
		area: "Media",
		setting: "Approve or decline an Overseerr request",
		surface: "POST /api/actions action=overseerr_review_request",
		status: tool("overseerr_review_request"),
	},
	{
		area: "Connections",
		setting: "Let Ancharr pause or resume downloads on a downloader connection",
		surface: "POST /api/actions downloadAccess",
		status: owner("Grants the agent authority over another system."),
	},
	{
		area: "Connections",
		setting: "Let Ancharr turn on the scenes of a Home Assistant connection",
		surface: "POST /api/actions sceneAccess",
		status: owner("Grants the agent authority over another system."),
	},
	{
		area: "Smart home",
		setting: "Turn on a scene",
		surface: "POST /api/actions action=home_turn_on_scene",
		status: tool("home_turn_on_scene"),
	},
	{
		area: "Media",
		setting: "Pause or resume a download transfer",
		surface: "POST /api/actions action=download_control_transfer",
		status: tool("download_control_transfer"),
	},
	// Knowledge
	{
		area: "Knowledge",
		setting: "Network profile (owner, domain, subnets, gateway, resolvers)",
		surface: "UI network-profile-form via POST /api/actions",
		status: tool("kb_set_network"),
	},
	{
		area: "Knowledge",
		setting: "Add a device",
		surface: "UI add-device via POST /api/actions",
		status: tool("kb_add_device"),
	},
	{
		area: "Knowledge",
		setting: "Add a service",
		surface: "UI add-service via POST /api/actions",
		status: tool("kb_add_service"),
	},
	{
		area: "Knowledge",
		setting: "Record a fact or runbook",
		surface: "POST /api/actions action=kb_record_fact",
		status: tool("kb_record_fact"),
	},
	{
		area: "Knowledge",
		setting: "Edit a device, service or fact",
		surface: "UI knowledge explorer",
		status: tool("kb_save"),
	},
	{
		area: "Knowledge",
		setting: "Delete a device, service, link or fact",
		surface: "Assistant proposal, approved in Hub AI",
		status: tool("kb_delete_propose"),
	},
	{
		area: "Knowledge",
		setting: "Preview an import",
		surface: "POST /api/kb action=preview",
		status: tool("kb_import_preview"),
	},
	{
		area: "Knowledge",
		setting: "Apply an import",
		surface: "POST /api/kb action=import",
		status: tool("kb_import_propose"),
	},
	{
		area: "Knowledge",
		setting: "Confirm a note the assistant wrote",
		surface: "POST /api/kb action=confirm",
		status: owner("Only the owner's own act makes a note theirs."),
	},
	{
		area: "Knowledge",
		setting: "Delete an entry on the Knowledge page",
		surface: "POST /api/kb action=remove",
		status: owner("The owner's own button. The assistant proposes instead."),
	},
	{
		area: "Knowledge",
		setting: "Bring back an entry deleted on the Knowledge page",
		surface: "POST /api/kb action=undo-remove",
		status: owner("Only a signed-in administrator's own request undoes it."),
	},
	{
		area: "Memory",
		setting: "Note a preference the assistant noticed",
		surface: "Assistant note, unconfirmed",
		status: tool("preference_note"),
	},
	{
		area: "Memory",
		setting: "Keep a preference the owner stated",
		surface: "Assistant proposal, confirmed in Hub AI",
		status: tool("preference_propose"),
	},
	{
		area: "Memory",
		setting: "Confirm or change a preference",
		surface: "POST /api/kb action=set-preference",
		status: owner("Only the owner's own act makes a preference theirs."),
	},
	{
		area: "Memory",
		setting: "Change an answer",
		surface: "POST /api/kb action=change-answer",
		status: owner("No assistant may write or change an owner's answer."),
	},
	{
		area: "Memory",
		setting: "Delete a preference or an answer",
		surface: "POST /api/kb action=forget",
		status: owner("What the assistant remembers is the owner's to delete."),
	},
	{
		area: "Knowledge",
		setting: "Dismiss a notice about kept records",
		surface: "POST /api/kb action=dismiss-notice",
		status: owner("Tells the owner about records that were left out."),
	},
	{
		area: "Knowledge",
		setting: "Try a failed knowledge import again",
		surface: "POST /api/kb action=retry",
		status: owner(
			"The assistant cannot run while the knowledge base is closed.",
		),
	},
	// Routines
	{
		area: "Routines",
		setting: "Run routines now",
		surface: "POST /api/routines action=run",
		status: tool("routines_run_propose"),
	},
	{
		area: "Routines",
		setting: "Run a whole-home checkup",
		surface: "POST /api/routines action=checkup",
		status: owner(
			"The owner starts a checkup. The assistant reads its results.",
		),
	},
	{
		area: "Routines",
		setting: "Turn a routine on or off, or change its interval",
		surface: "POST /api/routines action=configure",
		status: tool("routine_configure_propose"),
	},
	{
		area: "Routines",
		setting: "Create or edit a custom check",
		surface: "POST /api/routines action=save-check",
		status: tool("custom_check_propose"),
	},
	{
		area: "Routines",
		setting: "Turn a custom check on or off",
		surface: "POST /api/routines action=set-check-enabled",
		status: owner(
			"The owner's own switch on a check. The assistant proposes the whole check with custom_check_propose.",
		),
	},
	{
		area: "Routines",
		setting: "Run one custom check now",
		surface: "POST /api/routines action=run-check",
		status: owner(
			"The owner tries a single check by hand. The assistant proposes a run of the routines with routines_run_propose.",
		),
	},
	{
		area: "Routines",
		setting: "Delete a custom check",
		surface: "POST /api/routines action=delete-check",
		status: tool("custom_check_delete_propose"),
	},
	{
		area: "Routines",
		setting: "Acknowledge findings",
		surface: "POST /api/routines action=acknowledge",
		status: tool("findings_acknowledge_propose"),
	},
	// Network changes on other systems
	{
		area: "Network",
		setting: "Provision a private route (DNS record and proxy host)",
		surface: "POST /api/actions routePreview, action=provision_private_route",
		status: tool("provision_private_route"),
	},
	{
		area: "Network",
		setting: "Tag the NAS in Tailscale",
		surface: "POST /api/actions tailscaleTagPreview, action=tag_tailscale_nas",
		status: tool("tag_tailscale_nas"),
	},
	{
		area: "Proposals",
		setting: "Approve or reject a proposal, or undo an assistant's change",
		surface: "POST /api/actions approve|reject|undo",
		status: owner("Approval is the owner's decision by design."),
	},
	// AI
	{
		area: "AI",
		setting: "Provider and model",
		surface: "POST /api/ai/settings provider/model",
		status: owner(aiProvider),
	},
	{
		area: "AI",
		setting: "Provider API key (save or clear)",
		surface: "POST /api/ai/settings apiKey/clearKey, ?test",
		status: owner(aiProvider),
	},
	{
		area: "AI",
		setting: "Allow cloud context",
		surface: "POST /api/ai/settings cloudContextAllowed",
		status: owner("Decides what leaves the hub."),
	},
	{
		area: "AI",
		setting: "Reasoning level",
		surface: "POST /api/ai/settings reasoning",
		status: owner(aiProvider),
	},
	{
		area: "AI",
		setting: "Check the provider",
		surface: "POST /api/ai/settings?check",
		status: owner(aiProvider),
	},
	{
		area: "AI",
		setting: "Start, pause, resume, cancel or undo a setup run",
		surface:
			"GET/POST /api/ai/settings?agent op=start, op=pause, op=resume, op=cancel, op=undo",
		status: tool("setup_run_propose"),
	},
	{
		area: "AI",
		setting:
			"Answer a setup run's questions, enter its keys, choose for and approve its plan",
		surface:
			"POST /api/ai/settings?agent op=answer, op=credential, op=plan, op=plan-choice",
		status: owner("These are the owner's answers, keys and approval."),
	},
	{
		area: "AI",
		setting: "Steer a setup run with your own words",
		surface: "POST /api/ai/settings?agent op=steer",
		status: owner(
			"The run follows this as the owner's words, which no assistant may write.",
		),
	},
	{
		area: "AI",
		setting:
			"Name a device or service a setup run found, or confirm the service it suspects",
		surface:
			"POST /api/ai/settings?agent op=name, op=names, op=undo-names, op=confirm-service",
		status: owner(
			"Saved as the owner's own statement. The assistant uses kb_save.",
		),
	},
	{
		area: "AI",
		setting:
			"Scan a range for devices, or test one device's port, while adding a device",
		surface: "POST /api/ai/settings?agent op=discover-devices, op=check-bridge",
		status: owner(
			"The owner starts these from Add device, as an administrator. The assistant reads what is recorded.",
		),
	},
	{
		area: "AI",
		setting: "Budget of a setup run (steps, tokens, time)",
		surface: "POST /api/ai/settings?agent op=budget",
		status: owner("Decides what a run may spend."),
	},
	{
		area: "Curator",
		setting: "Daily token limit",
		surface: "POST /api/routines action=curator-tokens",
		status: owner("Decides what Ancharr may spend by itself."),
	},
	{
		area: "Curator",
		setting: "Whether a device is expected to be always on",
		surface: "POST /api/routines action=curator-watch",
		status: owner("Decides whose silence raises an alarm."),
	},
	{
		area: "Curator",
		setting: "Answer a question, undo a run, mark the summary as read",
		surface:
			"POST /api/routines action=curator-answer, action=curator-undo, action=curator-seen",
		status: owner("These are the owner's answers and undo."),
	},
	{
		area: "Curator",
		setting: "Record a device again that was removed",
		surface: "POST /api/routines action=curator-record-again",
		status: owner("The owner removed it, so only the owner takes that back."),
	},
	{
		area: "Connections",
		setting: "Approved networks and ranges Ancharr never contacts",
		surface:
			"POST /api/providers action=withdraw-range, action=never-contact, action=lift-exception, action=range-effect",
		status: owner("The owner alone decides which networks Ancharr contacts."),
	},
	{
		area: "Network",
		setting: "Compare a public name with the home's public address",
		surface: "POST /api/dns-drift",
		status: owner(
			"The owner starts this check and names the address it reads. It changes nothing.",
		),
	},
	// Agent keys
	{
		area: "Agent keys",
		setting: "Create an agent key (name, scope, expiry)",
		surface: "POST /api/agent-keys",
		status: owner("Agent keys are owner only."),
	},
	{
		area: "Agent keys",
		setting: "Revoke an agent key",
		surface: "DELETE /api/agent-keys",
		status: owner("Agent keys are owner only."),
	},
	// Notifications
	{
		area: "Notifications",
		setting: "Subscribe this browser",
		surface: "POST /api/push action=subscribe",
		status: owner("Belongs to one browser on one device."),
	},
	{
		area: "Notifications",
		setting: "Unsubscribe this browser",
		surface: "DELETE /api/push",
		status: owner("Belongs to one browser on one device."),
	},
	{
		area: "Notifications",
		setting: "Send a test notification",
		surface: "POST /api/push action=test",
		status: owner("Belongs to one browser on one device."),
	},
	{
		area: "Notifications",
		setting: "Which events notify",
		surface: "POST /api/push action=preferences",
		status: tool("notification_preferences_set"),
	},
	// Setup
	{
		area: "Setup",
		setting: "Claim the hub (first owner)",
		surface: "POST /api/setup",
		status: owner(accounts),
	},
	{
		area: "Setup",
		setting: "Setup guide on or off, goals, outcome",
		surface: "POST /api/setup?wizard enabled/goals/outcome",
		status: tool("setup_guide_set"),
	},
	// Accounts (Better Auth)
	{
		area: "Account",
		setting: "Name and profile",
		surface: "POST /api/auth/update-user",
		status: owner(accounts),
	},
	{
		area: "Account",
		setting: "Password",
		surface: "POST /api/auth/change-password",
		status: owner(accounts),
	},
	{
		area: "Account",
		setting: "Passkeys",
		surface: "/api/auth/passkey/*",
		status: owner(accounts),
	},
	{
		area: "Account",
		setting: "Two-factor authentication and backup codes",
		surface: "/api/auth/two-factor/*",
		status: owner(accounts),
	},
	{
		area: "Account",
		setting: "Sessions and linked accounts",
		surface:
			"/api/auth/list-sessions, revoke-session, revoke-other-sessions, unlink-account",
		status: owner(accounts),
	},
	{
		area: "Account",
		setting: "Email change, password recovery and account deletion",
		surface:
			"/api/auth/change-email, request-password-reset, reset-password, delete-user",
		status: owner(accounts),
	},
	{
		area: "Account",
		setting: "Phone number and SMS verification",
		surface: "/api/auth/phone-number/*",
		status: owner(accounts),
	},
	{
		area: "Sign-in",
		setting:
			"Sign-in methods, password breach check, Google One Tap and email/SMS webhooks",
		surface: "POST /api/admin/oauth action=save-settings",
		status: owner(accounts),
	},
	{
		area: "Sign-in",
		setting: "Built-in social identity providers (credentials and toggle)",
		surface:
			"POST /api/admin/oauth action=save-social, action=toggle-social, action=delete-social",
		status: owner(accounts),
	},
	{
		area: "Sign-in",
		setting: "Generic OAuth / OIDC identity providers",
		surface:
			"POST /api/admin/oauth action=save, action=validate, action=toggle, action=delete",
		status: owner(accounts),
	},
	{
		area: "Users",
		setting: "Create a user",
		surface: "/api/auth/admin/create-user",
		status: owner(accounts),
	},
	{
		area: "Users",
		setting: "Role",
		surface: "/api/auth/admin/set-role",
		status: owner(accounts),
	},
	{
		area: "Users",
		setting: "Ban, unban, revoke sessions",
		surface: "/api/auth/admin/ban-user, unban-user, revoke-user-sessions",
		status: owner(accounts),
	},
	// Deployment
	{
		area: "Deployment",
		setting: "Public URL, listeners, LAN shortcut, internet exposure",
		surface: "Environment (BETTER_AUTH_URL, compose)",
		status: owner("Opening the network to the internet is owner only."),
	},
	{
		area: "Deployment",
		setting: "Local model address",
		surface: "Environment (OLLAMA_BASE_URL)",
		status: owner(aiProvider),
	},
];

/** Agent tools that read only and so have no setting row. */
export const readOnlyTools = [
	"settings_status",
	"setup_run_status",
	"private_route_preview",
	"tailscale_tag_preview",
	"hub_briefing",
	"hub_review",
	"findings_list",
	"finding_evidence",
	"routines_list",
	"checkups_list",
	"checkup_read",
	"connections_readings",
	"hub_domain_status",
	"proposals_status",
	"kb_get_context_pack",
	"kb_revision",
	"kb_search",
	"inventory_search",
	"kb_list_hosts",
	"kb_list_services",
	"kb_list_facts",
	"kb_list_readings",
	"onboard_device_plan",
	"dns_list_records",
	"proxy_list_routes",
	"arr_list_services",
	"arr_overview",
	"overseerr_list_requests",
	"downloads_list_transfers",
	"home_list_scenes",
	"owner_form",
];

/** Counts for the report. */
export function capabilitySummary(): Record<CapabilityStatus["kind"], number> {
	const counts = { tool: 0, "ui-only": 0, missing: 0, "owner-only": 0 };
	for (const row of capabilityMatrix) counts[row.status.kind] += 1;
	return counts;
}
