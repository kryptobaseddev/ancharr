import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AISettings, ModelCatalog } from "#/lib/ai/settings";
import {
	LastCheck,
	ProviderSettings,
	submittedReasoning,
} from "./provider-settings";

const base: AISettings = {
	provider: "openai",
	model: "gpt-5.4-mini",
	cloudContextAllowed: true,
	ollamaOrigin: "http://127.0.0.1:11434",
	keys: { anthropic: "none", openai: "saved", gemini: "none" },
	canSaveKey: true,
	source: "saved",
	lastMcpRead: null,
	recent: [],
};
const noop = () => undefined;

it("offers save and test, and a re-test of the saved provider", () => {
	const html = renderToStaticMarkup(
		<ProviderSettings settings={base} onSave={noop} onUnauthorized={noop} />,
	);
	expect(html).toContain("Save and test");
	expect(html).toContain("Re-test OpenAI · gpt-5.4-mini");
	expect(html).not.toContain("Save provider");
	// A password field would let the browser save the key as this hub's login.
	expect(html).not.toContain('type="password"');
	expect(html).toContain("secret-input");
});

it("keeps the saved reasoning level when no model list was fetched", () => {
	const input = {
		settings: base,
		provider: base.provider,
		model: base.model,
		reasoning: "high" as const,
	};
	const failed: ModelCatalog = {
		provider: "openai",
		models: [],
		latest: [],
		fetchedAt: null,
		cause: "rate-limited",
	};
	const listed = (reasoningLevels: ("low" | "high")[]): ModelCatalog => ({
		...failed,
		cause: undefined,
		fetchedAt: "2026-12-24T04:00:00.000Z",
		models: [
			{
				id: base.model,
				displayName: base.model,
				family: "gpt-mini",
				deprecated: false,
				reasoningLevels,
			},
		],
	});
	for (const catalog of [null, failed])
		expect(submittedReasoning({ ...input, catalog })).toBe("high");
	expect(submittedReasoning({ ...input, catalog: listed(["high"]) })).toBe(
		"high",
	);
	// A list that was fetched decides, and a level never follows the owner to another model.
	expect(submittedReasoning({ ...input, catalog: listed(["low"]) })).toBeNull();
	expect(
		submittedReasoning({ ...input, model: "gpt-4o", catalog: null }),
	).toBeNull();
	const html = renderToStaticMarkup(
		<ProviderSettings
			settings={{ ...base, reasoning: "high" }}
			onSave={noop}
			onUnauthorized={noop}
		/>,
	);
	expect(html).toContain("Reasoning stays at high.");
});

it("shows the last check's provider, model, result, time and fixed cause", () => {
	const failed = renderToStaticMarkup(
		<LastCheck
			check={{
				provider: "openai",
				model: "gpt-5.4-mini",
				ok: false,
				cause: "invalid-key",
				at: "2026-12-24T04:00:00.000Z",
			}}
		/>,
	);
	expect(failed).toContain("Last check failed · OpenAI · gpt-5.4-mini");
	expect(failed).toContain("The provider rejected this API key.");
	const passed = renderToStaticMarkup(
		<LastCheck
			check={{ provider: "ollama", model: "llama3.2", ok: true, at: null }}
		/>,
	);
	expect(passed).toContain("Last check passed · Ollama · llama3.2");
	expect(renderToStaticMarkup(<LastCheck check={null} />)).toBe("");
});

it("offers to take consent back for the saved remote provider, by name", () => {
	const draw = (settings: Partial<AISettings>) =>
		renderToStaticMarkup(
			<ProviderSettings
				settings={{ ...base, ...settings }}
				onSave={noop}
				onUnauthorized={noop}
			/>,
		);
	const remote = {
		provider: "anthropic" as const,
		model: "example-model",
		cloudContextAllowed: true,
	};
	expect(draw(remote)).toContain("Stop sending data to Anthropic");
	expect(draw(remote)).toContain("Your key stays saved.");
	expect(draw({ ...remote, cloudContextAllowed: false })).not.toContain(
		"Stop sending data",
	);
	expect(
		draw({
			provider: "ollama",
			model: "example-model",
			ollamaOrigin: "http://127.0.0.1:11434",
			cloudContextAllowed: false,
		}),
	).not.toContain("Stop sending data");
});
