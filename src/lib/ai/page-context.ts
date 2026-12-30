/** Hub AI request field naming where a question was asked from. */
export const PAGE_CONTEXT_FIELD = "pageContext";

/**
 * A reference only: the page and at most one selected record. The hub reads what these name; no
 * label, value or record content is taken from the browser.
 */
export interface PageContextRef {
	page: string;
	deviceId?: string;
}
