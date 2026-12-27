import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
	type AISettings,
	chatErrorMessage,
	checkCauseMessage,
	checkCauses,
	type ModelCatalog,
} from "#/lib/ai/settings";
import {
	catalogModelChoice,
	LastCheck,
	ModelList,
	ProviderSettings,
	submittedReasoning,
	UnavailableModelNotice,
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

it("chooses a new cloud model from the live catalog, never a built-in cloud default", () => {
	const live: ModelCatalog = {
		provider: "openai",
		models: [],
		latest: [
			{
				id: "gpt-5.5-mini",
				displayName: "GPT 5.5 mini",
				family: "gpt-mini",
				deprecated: false,
				reasoningLevels: [],
			},
		],
		fetchedAt: "2026-12-24T04:00:00.000Z",
	};
	expect(catalogModelChoice("", live, "openai")).toBe("gpt-5.5-mini");
	expect(catalogModelChoice("owner-custom-id", live, "openai")).toBe(
		"owner-custom-id",
	);
	expect(catalogModelChoice("saved-model", live, "openai")).toBe("saved-model");
	expect(catalogModelChoice("", live, "anthropic")).toBe("");
	expect(catalogModelChoice("", { ...live, latest: [] }, "openai")).toBe("");
	for (const down of [
		null,
		{ ...live, latest: [], fetchedAt: null, cause: "unreachable" as const },
	])
		expect(catalogModelChoice("", down, "openai")).toBe("");
});

it("offers an explicit one-press replacement when a saved model disappears", () => {
	const html = renderToStaticMarkup(
		<UnavailableModelNotice
			model="saved-model"
			provider="openai"
			replacement="gpt-5.5-mini"
			onChoose={noop}
		/>,
	);
	expect(html).toContain('role="alert"');
	expect(html).toContain("saved-model is unavailable");
	expect(html).toContain("Use gpt-5.5-mini");
	expect(html).toContain('type="button"');
});

it("shows Ollama's installed models, or why there are none", () => {
	const draw = (catalog: Partial<ModelCatalog> | null, model = "llama3.2") =>
		renderToStaticMarkup(
			<ModelList
				provider="ollama"
				model={model}
				listed={
					catalog && {
						provider: "ollama",
						models: [],
						latest: [],
						fetchedAt: null,
						...catalog,
					}
				}
				listing={false}
				onRefresh={noop}
				onChoose={noop}
			/>,
		);
	const entry = (id: string) => ({
		id,
		displayName: id,
		family: "llama",
		deprecated: false,
		reasoningLevels: [],
	});
	const html = draw({
		latest: [entry("mistral:latest"), entry("llama3.2:latest")],
		fetchedAt: "2026-12-24T04:00:00.000Z",
	});
	expect(html).toContain("Installed models");
	expect(html).toContain('<option value="llama3.2:latest" selected="">');
	expect(html).toContain('<option value="mistral:latest">');
	expect(draw({ error: "Ollama is not running at home." })).toContain(
		"Ollama is not running at home.",
	);
	expect(draw(null)).toContain("Could not read the installed models.");
	expect(draw(null)).not.toContain("Add a key");
});

it("shows only fixed chat failure text, never a raw provider response", () => {
	expect(chatErrorMessage(checkCauses["invalid-key"])).toBe(
		checkCauses["invalid-key"],
	);
	const raw =
		"synthetic-key https://private-provider.example/v1/chat raw provider response";
	const safe = chatErrorMessage(raw);
	expect(safe).toContain("The model could not respond");
	expect(safe).not.toContain("synthetic-key");
	expect(safe).not.toContain("private-provider.example");
	expect(safe).not.toContain("raw provider response");
	const config = {
		provider: "ollama" as const,
		model: "llama3.2",
		ollamaOrigin: "http://127.0.0.1:11434",
	};
	const down = checkCauseMessage("ollama-down", config);
	expect(chatErrorMessage(down, config)).toBe(down);
	expect(chatErrorMessage(down)).toContain("The model could not respond");
	const waiting = checkCauseMessage("stream-timeout", config);
	expect(chatErrorMessage(waiting, config)).toBe(waiting);
});

it("offers save and test, and a re-test of the saved provider", () => {
	const html = renderToStaticMarkup(
		<ProviderSettings
			userId="owner"
			settings={base}
			onSave={noop}
			onUnauthorized={noop}
		/>,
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
			userId="owner"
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
	const ollama = renderToStaticMarkup(
		<LastCheck
			check={{
				provider: "ollama",
				model: "llama3.2",
				ok: false,
				cause: "ollama-down",
				at: "2026-12-24T04:00:00.000Z",
			}}
			ollamaOrigin="http://127.0.0.1:11434"
		/>,
	);
	expect(ollama).toContain("Last check failed · Ollama · llama3.2");
	expect(ollama).toContain("Ollama is not running at http://127.0.0.1:11434");
	expect(ollama).toContain("2026");
});

it("offers to take consent back for the saved remote provider, by name", () => {
	const draw = (settings: Partial<AISettings>) =>
		renderToStaticMarkup(
			<ProviderSettings
				userId="owner"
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
