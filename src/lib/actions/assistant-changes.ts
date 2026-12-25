/** Fixed words for what the assistant did by itself. Browser-safe. */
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

export interface AssistantReport {
	/** Changes of the last day, newest first. */
	changes: { id: string; text: string; target: string; at: string }[];
	total: number;
	/** Set once the assistant has saved as many new notes as it may in a day. */
	limit: string | null;
}
