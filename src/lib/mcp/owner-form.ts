/** The assistant's tool that asks the owner for a change's details as a form. Browser-safe. */
export const OWNER_FORM_ACTION = "owner_form";

/**
 * Changes whose review belongs to a page of their own, which shows what a form and a plan card
 * cannot: what a scene switches, locks included, and which container a restart stops.
 */
export const REVIEWED_ELSEWHERE: readonly string[] = [
	"home_turn_on_scene",
	"docker_container_restart",
];

/** One form as the hub returns it: the fields of a change, read from the action registry. */
export interface OwnerForm {
	action: string;
	question: string;
	fields: {
		name: string;
		kind: "text" | "number" | "toggle" | "choice";
		hint?: string;
		required: boolean;
		options?: string[];
	}[];
	values: Record<string, string | number | boolean>;
}
