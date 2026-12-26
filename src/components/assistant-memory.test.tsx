import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { MemoryItem } from "#/lib/kb/akb/memory.server";
import {
	filterMemoryItems,
	forgetBody,
	MemoryEntry,
	newPreferenceBody,
	normalizePreferenceTopic,
	saveBody,
} from "./assistant-memory";

const at = "2026-12-24T10:00:00.000Z";
const noted: MemoryItem = {
	kind: "preference",
	topic: "scan-pace",
	value: "Scan slowly",
	citation: "preference.scan-pace@2",
	from: "assistant",
	at,
};
const answered: MemoryItem = {
	kind: "answer",
	questionId: "q:1",
	question: "Is it yours?",
	answer: "Yes",
	citation: "owner_answer.x@1",
	from: "owner",
	by: "Sam",
	at,
};
const render = (item: MemoryItem) =>
	renderToStaticMarkup(
		<MemoryEntry item={item} busy={false} onSend={() => undefined} />,
	);

it("shows who said each thing, and offers Confirm only for what nobody confirmed", () => {
	expect(render(noted)).toContain("Not confirmed by a person");
	expect(render(noted)).toContain('aria-label="Confirm: scan pace"');
	expect(render(answered)).toContain("Said by Sam");
	expect(render(answered)).not.toContain("Confirm");
	for (const action of ["Edit", "Delete"])
		expect(render(answered)).toContain(`aria-label="${action}: Is it yours?"`);
});

it("names the version the owner was looking at in every request", () => {
	expect(saveBody(noted, "Fast")).toEqual({
		action: "set-preference",
		topic: "scan-pace",
		value: "Fast",
		expected: noted.citation,
	});
	expect(saveBody(answered, "No")).toMatchObject({
		action: "change-answer",
		questionId: "q:1",
		expected: answered.citation,
	});
	expect(forgetBody(answered)).toEqual({
		action: "forget",
		item: { questionId: "q:1" },
		expected: answered.citation,
	});
});

it("normalizes topics, builds new-preference payloads, and filters memory items", () => {
	expect(normalizePreferenceTopic(" Backup Window! ")).toBe("backup-window");
	expect(newPreferenceBody("Quiet Hours", "  After 11pm  ")).toEqual({
		action: "set-preference",
		topic: "quiet-hours",
		value: "After 11pm",
		expected: null,
	});
	const list = [noted, answered];
	expect(filterMemoryItems(list, "all", "")).toEqual(list);
	expect(filterMemoryItems(list, "preference", "")).toEqual([noted]);
	expect(filterMemoryItems(list, "answer", "")).toEqual([answered]);
	expect(filterMemoryItems(list, "unconfirmed", "")).toEqual([noted]);
	expect(filterMemoryItems(list, "all", "slowly")).toEqual([noted]);
	expect(filterMemoryItems(list, "all", "sam")).toEqual([answered]);
});
