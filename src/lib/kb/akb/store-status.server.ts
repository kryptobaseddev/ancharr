import { ActionFailure } from "#/lib/actions/journal.server";

const closed =
	"The knowledge base could not be opened. An administrator has to look at it.";

/**
 * Knowledge is not open. The rest of Ancharr keeps working, every read and write of knowledge is
 * refused with this fixed text, and an admin can try again from Knowledge. The message may reach
 * members, agents and stored findings; the detail may name files, so it is for administrators.
 */
export class KnowledgeUnavailable extends ActionFailure {
	constructor(
		message = closed,
		readonly detail = message,
	) {
		super(503, message);
	}

	/** A reason that only administrators may read. */
	static because(
		detail = "The knowledge base could not be opened. Your data was not changed. Try again. If that does not help, check that Ancharr may read and write its data folder.",
	): KnowledgeUnavailable {
		return new KnowledgeUnavailable(closed, detail);
	}
}
