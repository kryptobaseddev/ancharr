import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setOnlineStatusForTests } from "#/lib/offline-status";
import { askWithFinding } from "./briefing";
import {
	AssistantContextBanner,
	type AssistantHandoff,
	assistantContextKey,
	assistantPlaceholder,
	buildAssistantContext,
	contextualDrafts,
	contextualFollowUps,
	contextualManualActions,
	formatContextualQuestion,
	HubAIReplyFollowThrough,
	HubAssistantBar,
	HubAssistantDialogContent,
	isValidReturnTarget,
	pageContextRef,
	resolveAssistantHandoff,
	setupPathsForAccess,
	stripContextualPrefix,
} from "./hub-assistant";
import { DESKTOP_PAGES, type NavAccess } from "./hub-navigation";

const adminAccess: NavAccess = { sample: false, signedIn: true, isAdmin: true };
const memberAccess: NavAccess = {
	sample: false,
	signedIn: true,
	isAdmin: false,
};
const sampleAnonAccess: NavAccess = {
	sample: true,
	signedIn: false,
	isAdmin: false,
};
const sampleSignedInAccess: NavAccess = {
	sample: true,
	signedIn: true,
	isAdmin: true,
};
const noop = () => undefined;

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("contextual assistant model across all canonical pages and selected devices", () => {
	it("covers all 16 canonical page identifiers with short visible labels, valid canonical hashes, and contextual drafts", () => {
		expect(DESKTOP_PAGES).toHaveLength(16);
		for (const page of DESKTOP_PAGES) {
			const ctx = buildAssistantContext({ page, access: adminAccess });
			expect(ctx.page).toBe(page);
			expect(ctx.returnTarget.kind).toBe("page");
			expect(ctx.returnTarget.hash).toBe(`#${page}`);
			expect(isValidReturnTarget(ctx.returnTarget, adminAccess)).toBe(true);
			expect(ctx.label.length).toBeGreaterThan(0);
			expect(ctx.label.length).toBeLessThanOrEqual(48);

			const drafts = contextualDrafts(ctx);
			expect(drafts.length).toBe(3);
			for (const draft of drafts) {
				expect(draft.label.trim().length).toBeGreaterThan(0);
				expect(draft.prompt.trim().length).toBeGreaterThan(0);
			}
		}
	});

	it("uses short visible user-facing labels only for a selected device and preserves canonical device hash", () => {
		const ctx = buildAssistantContext({
			page: "devices",
			device: {
				id: "opaque-host-uuid-9876",
				name: "Media NAS",
			},
			deviceSource: "network",
			access: adminAccess,
		});

		expect(ctx.label).toBe("Media NAS");
		expect(ctx.scopeLabel).toBe("Devices · Media NAS");
		expect(ctx.returnTarget).toEqual({
			kind: "device",
			deviceId: "opaque-host-uuid-9876",
			deviceName: "Media NAS",
			from: "network",
			label: "Back to Media NAS",
			hash: "#devices/opaque-host-uuid-9876?from=network",
		});
		expect(isValidReturnTarget(ctx.returnTarget, adminAccess)).toBe(true);
		expect(assistantPlaceholder(ctx)).toBe("Ask about Media NAS");
		expect(
			assistantPlaceholder(
				buildAssistantContext({ page: "overview", access: adminAccess }),
			),
		).toBe("Ask about your hub");

		// Visible labels and starter prompts never leak opaque host identifiers.
		expect(ctx.scopeLabel).not.toContain("opaque-host-uuid-9876");
		const drafts = contextualDrafts(ctx);
		expect(drafts[0]?.label).toContain("Media NAS");
		expect(drafts[0]?.prompt).toContain("Media NAS");
		for (const draft of drafts) {
			expect(draft.prompt).not.toContain("opaque-host-uuid-9876");
		}
	});

	it("threads visible page or device context into freeform questions without duplicating names or touching finding IDs", () => {
		const deviceCtx = buildAssistantContext({
			page: "devices",
			device: { id: "host-01", name: "Archive NAS" },
			deviceSource: "devices",
			access: adminAccess,
		});
		const containersCtx = buildAssistantContext({
			page: "containers",
			access: adminAccess,
		});

		expect(formatContextualQuestion("Why is bay 3 warm?", deviceCtx)).toBe(
			"On Devices · Archive NAS: Why is bay 3 warm?",
		);
		expect(
			formatContextualQuestion(
				"Which containers are restarting?",
				containersCtx,
			),
		).toBe("Which containers are restarting?");
		expect(
			formatContextualQuestion("What failed overnight?", containersCtx),
		).toBe("On Containers: What failed overnight?");
		expect(
			formatContextualQuestion("Check Archive NAS storage status", deviceCtx),
		).toBe("Check Archive NAS storage status");

		const findingQuestion = askWithFinding({
			ask: 'The download "Example Film" is stalled.',
			fingerprint: "stalled-downloads:item:dl-1",
		});
		expect(formatContextualQuestion(findingQuestion, containersCtx)).toBe(
			findingQuestion,
		);
	});

	it("blocks unvalidated or unauthorized return targets", () => {
		const adminCtx = buildAssistantContext({
			page: "admin",
			access: adminAccess,
		});
		expect(isValidReturnTarget(adminCtx.returnTarget, adminAccess)).toBe(true);
		expect(isValidReturnTarget(adminCtx.returnTarget, memberAccess)).toBe(
			false,
		);
		expect(isValidReturnTarget(adminCtx.returnTarget, sampleAnonAccess)).toBe(
			false,
		);

		expect(
			isValidReturnTarget(
				{
					kind: "page",
					page: "network",
					label: "Tampered",
					hash: "https://evil.example/#network",
				},
				adminAccess,
			),
		).toBe(false);
		expect(
			isValidReturnTarget(
				{
					kind: "device",
					deviceId: "nas-01",
					deviceName: "Media NAS",
					from: "devices",
					label: "Back to Media NAS",
					hash: "#devices/other-host",
				},
				adminAccess,
			),
		).toBe(false);
	});
});

describe("keyless manual actions, setup paths, sample isolation, and member gates", () => {
	it("provides declarative real manual actions without a model and gates admin-only actions", () => {
		const overviewAdmin = contextualManualActions({
			page: "overview",
			sample: false,
			isAdmin: true,
			canManageRoutines: true,
		});
		expect(overviewAdmin.map((a) => a.id)).toEqual([
			"run-checks",
			"add-device",
			"search",
		]);

		const deviceAdmin = contextualManualActions({
			page: "devices",
			sample: false,
			isAdmin: true,
			canManageRoutines: true,
			device: { id: "nas-1", name: "Media NAS", nasEligible: true },
		});
		expect(deviceAdmin.map((a) => a.id)).toEqual([
			"add-device-service",
			"route-setup",
			"tag-nas",
		]);

		const deviceSample = contextualManualActions({
			page: "devices",
			sample: true,
			isAdmin: false,
			canManageRoutines: false,
			device: { id: "nas-1", name: "Media NAS", nasEligible: true },
		});
		expect(deviceSample.map((a) => a.id)).toEqual([
			"add-device-service",
			"search",
		]);

		const overviewMember = contextualManualActions({
			page: "overview",
			sample: false,
			isAdmin: false,
			canManageRoutines: false,
		});
		expect(overviewMember.map((a) => a.id)).toEqual(["search"]);
	});

	it("offers the matching Systems action and excludes planned service hosts", () => {
		const access = { sample: false, isAdmin: true, canManageRoutines: false };
		for (const [page, action] of [
			["network", "add-network"],
			["containers", "link-container"],
			["services", "add-service"],
			["devices", "add-device"],
		] as const) {
			expect(
				contextualManualActions({ page, ...access }).map((a) => a.id),
			).toContain(action);
			expect(
				contextualManualActions({ page, ...access, isAdmin: false }).map(
					(a) => a.id,
				),
			).toEqual(["search"]);
		}
		expect(
			contextualManualActions({
				page: "devices",
				...access,
				device: { id: "future", name: "Future host", planned: true },
			}).map((a) => a.id),
		).not.toContain("add-device-service");
	});

	it("exposes direct BYOK/local and scoped MCP key paths only for signed-in private admins", () => {
		const adminPaths = setupPathsForAccess(adminAccess);
		expect(adminPaths.map((item) => item.id)).toEqual([
			"open-provider-settings",
			"open-admin-keys",
		]);
		expect(adminPaths.find((p) => p.id === "open-admin-keys")?.hash).toBe(
			"#admin",
		);
		expect(setupPathsForAccess(memberAccess)).toEqual([]);
		expect(setupPathsForAccess(sampleAnonAccess)).toEqual([]);
		expect(setupPathsForAccess(sampleSignedInAccess)).toEqual([]);
	});
});

describe("accessible UI rendering, keyless flow, post-reply follow-through, and zero silent calls", () => {
	it("renders one Ask button that says how much waits, with the page's actions beside it, and no wide bar or silent fetch", () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);

		const ctx = buildAssistantContext({
			page: "devices",
			device: { id: "nas-1", name: "Media NAS" },
			deviceSource: "devices",
			access: adminAccess,
		});
		const bar = (
			state: {
				count?: number;
				expanded?: boolean;
				conversationOpen?: boolean;
			} = {},
		) => (
			<HubAssistantBar
				{...state}
				context={ctx}
				manualActions={contextualManualActions({
					page: "devices",
					sample: false,
					isAdmin: true,
					canManageRoutines: true,
					device: { id: "nas-1", name: "Media NAS", nasEligible: true },
				})}
				setupPaths={setupPathsForAccess(adminAccess)}
				sample={false}
				signedIn
				onAsk={noop}
				onDraftHandoff={noop}
				onRunAction={noop}
				onSetupPath={noop}
			/>
		);
		const html = renderToStaticMarkup(bar());

		expect(html).toContain('class="ask-launcher"');
		expect(html).not.toContain("<input");
		expect(html).not.toContain('class="ask-bar"');
		expect(html).toMatch(
			/<button[^>]*class="ask-launcher-open"[^>]*aria-label="Ask Ancharr"/,
		);
		expect(html).toContain('aria-haspopup="dialog"');
		expect(html).toContain(
			'aria-label="Context actions and drafts for Devices · Media NAS"',
		);
		expect(html).not.toContain("nas-1");

		// With the workspace on screen the button is out of the way; collapsed, it leads back.
		expect(renderToStaticMarkup(bar({ expanded: true }))).toContain(
			'<div class="ask-launcher" hidden="">',
		);
		const collapsed = renderToStaticMarkup(bar({ conversationOpen: true }));
		expect(collapsed).not.toContain('hidden=""');
		expect(collapsed).toContain(
			'aria-label="Ask Ancharr, back to the open conversation"',
		);

		// Zero and unknown show no number; an unknown number is never called zero.
		for (const count of [undefined, 0])
			expect(renderToStaticMarkup(bar({ count }))).not.toContain(
				"ask-launcher-count",
			);
		expect(renderToStaticMarkup(bar({ count: 1 }))).toContain(
			'aria-label="Ask Ancharr, 1 thing needs you"',
		);
		const three = renderToStaticMarkup(
			bar({ count: 3, conversationOpen: true }),
		);
		expect(three).toContain(
			'aria-label="Ask Ancharr, 3 things need you, back to the open conversation"',
		);
		expect(three).toContain('<span class="ask-launcher-count">3</span>');

		// Offline nothing new can be asked, but an open conversation stays in reach.
		const opener = (html: string) =>
			/<button[^>]*class="ask-launcher-open"[^>]*>/.exec(html)?.[0] ?? "";
		setOnlineStatusForTests(false);
		try {
			expect(opener(renderToStaticMarkup(bar()))).toContain('disabled=""');
			const kept = opener(
				renderToStaticMarkup(bar({ conversationOpen: true })),
			);
			expect(kept).not.toContain("disabled");
			expect(kept).toContain("back to the open conversation");
		} finally {
			setOnlineStatusForTests(undefined);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("renders keyless manual actions, editable draft review, and direct BYOK/MCP links in dialog content", () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);

		const ctx = buildAssistantContext({
			page: "network",
			access: adminAccess,
		});
		const adminHtml = renderToStaticMarkup(
			<HubAssistantDialogContent
				context={ctx}
				manualActions={contextualManualActions({
					page: "network",
					sample: false,
					isAdmin: true,
					canManageRoutines: true,
				})}
				drafts={contextualDrafts(ctx)}
				setupPaths={setupPathsForAccess(adminAccess)}
				sample={false}
				signedIn
				draftValue="On Network: Check DNS caveats"
				onDraftChange={noop}
				onRunAction={noop}
				onOpenDraft={noop}
				onSetupPath={noop}
			/>,
		);

		expect(adminHtml).toContain("Manual actions · No model needed");
		expect(adminHtml).toContain("Set up private route");
		expect(adminHtml).toContain("Draft for Hub AI · Editable before sending");
		expect(adminHtml).toContain("On Network: Check DNS caveats");
		expect(adminHtml).toContain("Nothing is sent until you confirm in Hub AI.");
		expect(adminHtml).toContain("Review in Hub AI");
		expect(adminHtml).toContain("Local or BYOK model");
		expect(adminHtml).toContain("Scoped MCP keys");

		// Sample dialog stays isolated: no private BYOK/MCP setup paths, explicit sign-in prompt.
		const sampleHtml = renderToStaticMarkup(
			<HubAssistantDialogContent
				context={buildAssistantContext({
					page: "network",
					access: sampleAnonAccess,
				})}
				manualActions={contextualManualActions({
					page: "network",
					sample: true,
					isAdmin: false,
					canManageRoutines: false,
				})}
				drafts={contextualDrafts(ctx)}
				setupPaths={setupPathsForAccess(sampleAnonAccess)}
				sample
				signedIn={false}
				draftValue=""
				onDraftChange={noop}
				onRunAction={noop}
				onOpenDraft={noop}
				onSetupPath={noop}
				onSampleAction={noop}
			/>,
		);
		expect(sampleHtml).toContain("Sample mode uses example inventory only");
		expect(sampleHtml).toContain("Sign in to your hub");
		expect(sampleHtml).not.toContain("Local or BYOK model");
		expect(sampleHtml).not.toContain("Scoped MCP keys");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("renders a single compact context return strip and post-reply evidence follow-ups without duplicating Knowledge", () => {
		const deviceCtx = buildAssistantContext({
			page: "devices",
			device: { id: "nas-01", name: "Media NAS" },
			deviceSource: "overview",
			access: adminAccess,
		});

		const banner = renderToStaticMarkup(
			<AssistantContextBanner
				context={deviceCtx}
				note="Read on the hub."
				onReturnToSource={noop}
				onClear={noop}
				onAttach={noop}
			/>,
		);
		// What is attached can be opened and read: the page and the one selected device, by name.
		expect(banner).toContain("<summary");
		expect(banner).toContain("Looking at: Devices · Media NAS");
		expect(banner).toContain(">Devices</dd>");
		expect(banner).toContain(">Media NAS</dd>");
		expect(banner).toContain("Read on the hub.");
		expect(banner).not.toContain("nas-01");
		expect(banner).toContain("Back to Media NAS");
		expect(banner).toContain('aria-label="Clear page context"');
		const cleared = renderToStaticMarkup(
			<AssistantContextBanner
				note="Read on the hub."
				clearedNote="Shared memory may still go."
				onAttach={noop}
			/>,
		);
		expect(cleared).toContain("No page attached");
		// Clearing the page does not hide what a question still carries.
		expect(cleared).toContain("Shared memory may still go.");
		expect(cleared).toContain('aria-label="Attach this page"');
		expect(cleared).not.toContain("<summary");
		// A device goes to the hub as its id, a page as its own; never a label.
		expect(pageContextRef(deviceCtx)).toEqual({
			page: "devices",
			deviceId: "nas-01",
		});
		expect(
			pageContextRef(
				buildAssistantContext({ page: "network", access: adminAccess }),
			),
		).toEqual({ page: "network" });

		const beforeReply = renderToStaticMarkup(
			<HubAIReplyFollowThrough
				context={deviceCtx}
				hasReply={false}
				isLoading={false}
				onPickFollowUp={noop}
				onReturnToSource={noop}
				onKnowledge={noop}
			/>,
		);
		expect(beforeReply).not.toContain("Evidence-based follow-ups");
		expect(beforeReply).toContain("Back to Media NAS");
		expect(beforeReply).toContain("Source · Knowledge base");

		const afterReply = renderToStaticMarkup(
			<HubAIReplyFollowThrough
				context={deviceCtx}
				hasReply
				isLoading={false}
				onPickFollowUp={noop}
				onReturnToSource={noop}
				onKnowledge={noop}
			/>,
		);
		expect(afterReply).toContain(
			"Evidence-based follow-ups · Click to edit before sending",
		);
		for (const item of contextualFollowUps(deviceCtx)) {
			expect(afterReply).toContain(item.label);
		}
		expect(afterReply).toContain("Back to Media NAS");
		expect(afterReply).toContain("Source · Knowledge base");

		// Returning to Knowledge does not render a duplicate Knowledge base button.
		const knowledgeCtx = buildAssistantContext({
			page: "knowledge",
			access: adminAccess,
		});
		const knowledgeFooter = renderToStaticMarkup(
			<HubAIReplyFollowThrough
				context={knowledgeCtx}
				hasReply={false}
				isLoading={false}
				onPickFollowUp={noop}
				onReturnToSource={noop}
				onKnowledge={noop}
			/>,
		);
		expect(knowledgeFooter).toContain("Back to Knowledge");
		expect(knowledgeFooter).not.toContain("Source · Knowledge base");
	});

	it("wraps long assistant dialog prompts, device labels, and captions without clipping Review in Hub AI", () => {
		const adminCtx = buildAssistantContext({
			page: "admin",
			access: adminAccess,
		});
		const adminDialogHtml = renderToStaticMarkup(
			<HubAssistantDialogContent
				context={adminCtx}
				manualActions={contextualManualActions({
					page: "admin",
					sample: false,
					isAdmin: true,
					canManageRoutines: true,
				})}
				drafts={contextualDrafts(adminCtx)}
				setupPaths={setupPathsForAccess(adminAccess)}
				sample={false}
				signedIn
				draftValue=""
				onDraftChange={noop}
				onRunAction={noop}
				onOpenDraft={noop}
				onSetupPath={noop}
			/>,
		);
		expect(adminDialogHtml).toContain(
			"Which checks can a read-only agent key run, and which changes need my approval?",
		);
		expect(adminDialogHtml).toContain("Review in Hub AI");
		expect(adminDialogHtml).toContain("break-words");
		expect(adminDialogHtml).not.toContain("truncate");

		const longDeviceCtx = buildAssistantContext({
			page: "devices",
			device: {
				id: "nas-long",
				name: "Primary Homelab Storage NAS Chassis 8-Bay",
			},
			deviceSource: "devices",
			access: adminAccess,
		});
		const deviceDialogHtml = renderToStaticMarkup(
			<HubAssistantDialogContent
				context={longDeviceCtx}
				manualActions={contextualManualActions({
					page: "devices",
					sample: false,
					isAdmin: true,
					canManageRoutines: true,
					device: {
						id: "nas-long",
						name: "Primary Homelab Storage NAS Chassis 8-Bay",
						nasEligible: true,
					},
				})}
				drafts={contextualDrafts(longDeviceCtx)}
				setupPaths={setupPathsForAccess(adminAccess)}
				sample={false}
				signedIn
				draftValue=""
				onDraftChange={noop}
				onRunAction={noop}
				onOpenDraft={noop}
				onSetupPath={noop}
			/>,
		);
		expect(deviceDialogHtml).toContain("Review in Hub AI");
		expect(deviceDialogHtml).not.toContain("truncate");

		const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
		expect(css).toContain(".ask-launcher .ask-bar-trigger");
		// The button and the workspace keep clear of the notch and the home indicator.
		expect(css).toMatch(/\.ask-launcher \{[^}]*var\(--safe-bottom\)/);
		expect(css).toMatch(/\.ask-drawer \{[^}]*var\(--safe-top\)/);
		expect(css).toContain(".assistant-context-bar");
		expect(css).toContain(".assistant-actions-row");
		expect(css).toContain("overflow-wrap: anywhere;");
		expect(css).toMatch(
			/\.assistant-section\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
		);
		expect(css).toMatch(
			/\.assistant-draft-box\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
		);
		expect(css).not.toMatch(/\.hub-dialog\s*\{[^}]*overflow-x:\s*hidden/);

		// Hub AI starter cards keep item.prompt for onClick without rendering duplicate subtitles.
		const hubAiSource = readFileSync(
			resolve(process.cwd(), "src/components/hub-ai.tsx"),
			"utf8",
		);
		expect(hubAiSource).toContain(
			"setInput(formatContextualQuestion(item.prompt, context))",
		);
		expect(hubAiSource).not.toContain("{item.prompt !== item.label &&");
	});

	it("clears stale assistant handoff when leaving AI or reopening #ai via nav without a pending handoff", () => {
		const deviceCtx = buildAssistantContext({
			page: "devices",
			device: { id: "nas-01", name: "Media NAS" },
			deviceSource: "network",
			access: adminAccess,
		});
		const activeHandoff: AssistantHandoff = {
			id: 1,
			draft: "On Devices · Media NAS: Why is bay 3 warm?",
			context: deviceCtx,
			initialView: "chat",
		};

		// Landing on #ai from an active launcher handoff preserves it.
		expect(resolveAssistantHandoff("ai", activeHandoff)).toEqual(activeHandoff);
		// Navigating away to any other page clears the handoff.
		expect(resolveAssistantHandoff("overview", activeHandoff)).toBeUndefined();
		expect(resolveAssistantHandoff("devices", activeHandoff)).toBeUndefined();
		// Reopening #ai directly via nav (no pending handoff) starts fresh with no prior draft or context.
		expect(resolveAssistantHandoff("ai", undefined)).toBeUndefined();
	});

	it("strips auto-added device or page prefix on Clear while keeping user-typed text intact", () => {
		const deviceCtx = buildAssistantContext({
			page: "devices",
			device: { id: "nas-01", name: "Media NAS" },
			deviceSource: "devices",
			access: adminAccess,
		});
		const containersCtx = buildAssistantContext({
			page: "containers",
			access: adminAccess,
		});

		const prefixedDevice = formatContextualQuestion(
			"Why is bay 3 warm?",
			deviceCtx,
		);
		expect(prefixedDevice).toBe("On Devices · Media NAS: Why is bay 3 warm?");
		expect(stripContextualPrefix(prefixedDevice, deviceCtx)).toBe(
			"Why is bay 3 warm?",
		);
		expect(
			stripContextualPrefix("On Media NAS: Check SMART temps", deviceCtx),
		).toBe("Check SMART temps");

		const prefixedPage = formatContextualQuestion(
			"What failed overnight?",
			containersCtx,
		);
		expect(prefixedPage).toBe("On Containers: What failed overnight?");
		expect(stripContextualPrefix(prefixedPage, containersCtx)).toBe(
			"What failed overnight?",
		);

		// User-typed text without an auto-added prefix is untouched.
		expect(
			stripContextualPrefix("Check Media NAS storage status", deviceCtx),
		).toBe("Check Media NAS storage status");
	});

	it("never injects hidden prompt context on submit and avoids duplicating empty-state BYOK/MCP controls", () => {
		const hubAiSource = readFileSync(
			resolve(process.cwd(), "src/components/hub-ai.tsx"),
			"utf8",
		);
		// Conversation submit sends only the visible editable input, never re-wrapping formatContextualQuestion.
		expect(hubAiSource).toContain("const outgoing = input.trim();");
		expect(hubAiSource).not.toContain(
			"const outgoing = formatContextualQuestion(",
		);
		// Connected tools does not duplicate a separate Scoped MCP keys row below MCP server.
		expect(hubAiSource).not.toContain(">Scoped MCP keys<");

		// Workspace clears handoff on user/workspace changes and non-handoff navigation.
		const hubSource = readFileSync(
			resolve(process.cwd(), "src/components/hub.tsx"),
			"utf8",
		);
		expect(hubSource).toContain("resolveAssistantHandoff(");
		expect(hubSource).toContain("clearAssistantHandoff()");
		expect(hubSource).toContain("[workspaceScope]");
	});

	it("gives the same page or device one key across polling rerenders, and another one its own", () => {
		const devicePoll1 = buildAssistantContext({
			page: "devices",
			device: { id: "nas-01", name: "Media NAS" },
			deviceSource: "devices",
			access: adminAccess,
		});
		const devicePoll2 = buildAssistantContext({
			page: "devices",
			device: { id: "nas-01", name: "Media NAS" },
			deviceSource: "devices",
			access: adminAccess,
		});
		const otherDevice = buildAssistantContext({
			page: "devices",
			device: { id: "nas-02", name: "Backup NAS" },
			deviceSource: "devices",
			access: adminAccess,
		});
		const networkPage = buildAssistantContext({
			page: "network",
			access: adminAccess,
		});

		// Fresh object instances for the same device/page share one stable key.
		expect(devicePoll1).not.toBe(devicePoll2);
		expect(assistantContextKey(devicePoll1)).toBe(
			assistantContextKey(devicePoll2),
		);
		expect(assistantContextKey(devicePoll1)).not.toBe(
			assistantContextKey(otherDevice),
		);
		expect(assistantContextKey(devicePoll1)).not.toBe(
			assistantContextKey(networkPage),
		);
	});
});
