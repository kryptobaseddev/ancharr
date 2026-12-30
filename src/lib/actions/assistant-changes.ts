/** Fixed words for what changed on the assistant's proposal. Browser-safe. */
export const assistantChangeNames: Readonly<Record<string, string>> = {
	connection_save: "Saved a connection",
	connection_schedule: "Changed automatic checks",
	custom_check_propose: "Added a custom check",
	kb_delete_propose: "Removed a knowledge entry",
	kb_save: "Saved a knowledge entry",
	notification_preferences_set: "Changed notifications",
	preference_note: "Noted a preference",
	routine_configure_propose: "Changed a routine",
	setup_guide_set: "Changed the setup guide",
};

/** What a plan would do, in words for its approval card. Every change in the registry has one. */
export const planNames: Readonly<Record<string, string>> = {
	connection_delete_propose: "Remove a connection",
	connection_save: "Save a connection",
	connection_schedule: "Change automatic checks",
	custom_check_delete_propose: "Delete a custom check",
	custom_check_propose: "Add a custom check",
	docker_container_restart: "Restart a container",
	download_control_transfer: "Pause or resume a download",
	findings_acknowledge_propose: "Acknowledge findings",
	home_turn_on_scene: "Turn on a scene",
	kb_add_device: "Add a device",
	kb_add_service: "Add a service",
	kb_agent_change: "Change knowledge entries",
	kb_delete_propose: "Remove a knowledge entry",
	kb_import_propose: "Import knowledge",
	kb_record_fact: "Record a note",
	kb_save: "Save a knowledge entry",
	kb_set_network: "Change network details",
	notification_preferences_set: "Change notifications",
	overseerr_review_request: "Approve or decline a media request",
	preference_note: "Keep a noticed preference",
	preference_propose: "Keep a preference",
	provision_private_route: "Create a private address",
	routine_configure_propose: "Change a routine",
	routines_run_propose: "Run routines now",
	setup_guide_set: "Change the setup guide",
	setup_run_propose: "Start or change a setup run",
	tag_tailscale_nas: "Tag a device in Tailscale",
};

/** A plan's name in words. One the list does not know is still read as words, never as a tool. */
export function planName(action: string): string {
	const words = action.replace(/_propose$/, "").replaceAll(/[_-]+/g, " ");
	return planNames[action] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

export interface AssistantReport {
	/** Changes of the last day, newest first. */
	changes: { id: string; text: string; target: string; at: string }[];
	total: number;
	/** Set once the assistant has saved as many new notes as it may in a day. */
	limit: string | null;
}
