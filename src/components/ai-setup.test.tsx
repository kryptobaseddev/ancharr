import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AISettings } from "#/lib/ai/settings";
import { McpFirstRead, ModelSetupGuide, modelSetupState } from "./ai-setup";
import { hubAiHeaderSummary, providerSettingsSummary } from "./hub-ai";

const base: AISettings = {
	provider: "ollama",
	model: "llama3.2",
	cloudContextAllowed: false,
	ollamaOrigin: "http://127.0.0.1:11434",
	keys: { anthropic: "none", openai: "none", gemini: "none" },
	canSaveKey: true,
	source: "saved",
	lastMcpRead: null,
	recent: [],
};
const noop = () => undefined;

it("does not treat the built-in default as a choice, and separates key, consent and ready", () => {
	expect(modelSetupState({ ...base, source: "default" })).toBe("unchosen");
	expect(modelSetupState(base)).toBe("local-ready");
	expect(
		modelSetupState({ ...base, ollamaOrigin: "http://192.168.1.20:11434" }),
	).toBe("needs-consent");
	expect(modelSetupState({ ...base, model: "gpt-oss:120b-cloud" })).toBe(
		"needs-consent",
	);
	const openai = { ...base, provider: "openai" as const, model: "gpt-4o-mini" };
	expect(modelSetupState({ ...openai, model: "" })).toBe("unchosen");
	expect(modelSetupState(openai)).toBe("needs-key");
	expect(
		modelSetupState({ ...openai, keys: { ...base.keys, openai: "saved" } }),
	).toBe("needs-consent");
	expect(
		modelSetupState({
			...openai,
			keys: { ...base.keys, openai: "environment" },
			cloudContextAllowed: true,
		}),
	).toBe("cloud-ready");
});

it("offers local, bring-your-own-key or skip, and never claims the model is reachable", () => {
	const first = renderToStaticMarkup(
		<ModelSetupGuide
			settings={{ ...base, source: "default" }}
			onOpenSettings={noop}
			onSkip={noop}
		/>,
	);
	for (const text of [
		"Choose how Hub AI runs",
		"Use a local model",
		"Use my own API key",
		"Skip for now",
		"come back any time",
		"works without it",
	])
		expect(first).toContain(text);

	const ready = renderToStaticMarkup(
		<ModelSetupGuide settings={base} onOpenSettings={noop} />,
	);
	expect(ready).toContain("open Provider settings and select Save and test");
	expect(ready).not.toContain("connection check passed");
	const checked = renderToStaticMarkup(
		<ModelSetupGuide
			settings={{ ...base, checked: true }}
			onOpenSettings={noop}
		/>,
	);
	expect(checked).toContain("last connection check passed");
	expect(checked).toContain("read-only hub briefing");
	expect(ready).not.toContain("Skip for now");
	expect(ready).not.toMatch(/connected|reachable now|online/i);
});

it("starts agents read only with a placeholder key and confirms only a real first read", () => {
	const waiting = renderToStaticMarkup(
		<McpFirstRead origin="https://hub.example.org" lastRead={null} />,
	);
	expect(waiting).toContain("https://hub.example.org/mcp");
	expect(waiting).toContain("Bearer &lt;your read-only key&gt;");
	expect(waiting).toContain("Read only");
	expect(waiting).toContain("hub_briefing");
	expect(waiting).toContain("Waiting for a first read");
	expect(waiting).not.toMatch(/ak_[A-Za-z0-9]/);

	const done = renderToStaticMarkup(
		<McpFirstRead
			origin="https://hub.example.org"
			lastRead={{ action: "hub_briefing", at: "2030-01-01T00:00:00.000Z" }}
		/>,
	);
	expect(done).toContain("First read confirmed");
	expect(done).toContain('dateTime="2030-01-01T00:00:00.000Z"');
});

it('shows "No model chosen" when unchosen and what needs approval once configured', () => {
	const unchosen: AISettings = { ...base, source: "default" };
	expect(hubAiHeaderSummary(unchosen)).toBe("No model chosen");
	expect(hubAiHeaderSummary(unchosen)).not.toContain("Ollama");
	expect(hubAiHeaderSummary(unchosen)).not.toContain("Read only");
	expect(providerSettingsSummary(unchosen)).toBe("No model chosen");
	expect(providerSettingsSummary(unchosen)).not.toContain("Ollama");
	expect(providerSettingsSummary(unchosen)).not.toContain("llama3.2");

	expect(hubAiHeaderSummary(base)).toBe(
		"Ollama  ·  On this hub  ·  Small changes apply at once with undo, others need approval",
	);
	expect(
		hubAiHeaderSummary({
			...base,
			provider: "openai",
			model: "gpt-4o-mini",
		}),
	).toBe(
		"OpenAI  ·  External context  ·  Small changes apply at once with undo, others need approval",
	);
	expect(providerSettingsSummary(base)).toBe("Ollama · llama3.2");
	expect(providerSettingsSummary(undefined)).toBe("Local and cloud models");
});
