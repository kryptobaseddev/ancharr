import { Check, Cpu } from "lucide-react";
import { useState } from "react";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import {
	type AISettings,
	type ByokProvider,
	defaultModels,
	needsConsent,
	providers,
} from "#/lib/ai/settings";
import { sessionRequest } from "#/lib/owner-request";

export const providerNames = {
	ollama: "Ollama",
	anthropic: "Anthropic",
	openai: "OpenAI",
	gemini: "Gemini",
};
const keyLabels = {
	saved: "Key saved",
	environment: "Server key",
	none: "No key added",
};
export const settingsPath = "/api/ai/settings";

/** Save model and consent settings without initiating a provider request. */
export function ProviderSettings({
	settings,
	onSave,
	onUnauthorized,
}: {
	settings?: AISettings;
	onSave: (settings: AISettings) => void;
	onUnauthorized: () => void;
}) {
	const [provider, setProvider] = useState<ByokProvider>(
		settings?.provider ?? "ollama",
	);
	const [model, setModel] = useState(settings?.model ?? defaultModels.ollama);
	const [allow, setAllow] = useState(settings?.cloudContextAllowed ?? false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [clearKey, setClear] = useState(false);
	const remote = needsConsent(
		provider,
		model,
		settings?.ollamaOrigin ?? "http://127.0.0.1:11434",
	);
	function row(name: ByokProvider) {
		return (
			<button
				aria-pressed={provider === name}
				key={name}
				type="button"
				className="flex min-h-14 w-full items-center justify-between gap-3 text-left"
				onClick={() => {
					if (name === provider) return;
					setProvider(name);
					setModel(
						name === settings?.provider ? settings.model : defaultModels[name],
					);
					setAllow(false);
					setError("");
					setClear(false);
				}}
			>
				<span className="flex items-center gap-2">
					{name === "ollama" && (
						<Cpu aria-hidden className="size-5 text-primary" />
					)}
					{providerNames[name]}
				</span>
				<span className="ml-auto text-right text-sm text-muted-foreground">
					{name === "ollama"
						? "Local provider"
						: settings
							? keyLabels[settings.keys[name]]
							: "Cloud model"}
				</span>
				{provider === name && (
					<Check aria-hidden className="size-4 text-primary" />
				)}
			</button>
		);
	}
	return (
		<form
			className="space-y-4"
			onSubmit={async (event) => {
				event.preventDefault();
				if (!settings || saving) return;
				const form = event.currentTarget;
				const field = form.querySelector<HTMLInputElement>("[name=apiKey]");
				const apiKey = field?.value.trim();
				if (field) field.value = "";
				setSaving(true);
				setError("");
				try {
					onSave(
						await sessionRequest<AISettings>(settingsPath, {
							provider,
							model,
							apiKey: apiKey || undefined,
							clearKey,
							cloudContextAllowed: remote && allow,
						}),
					);
					setClear(false);
				} catch (cause) {
					if (cause instanceof Response && cause.status === 401) {
						onUnauthorized();
						return;
					}
					setError(
						"Unable to save. Check your model name and the hub’s encryption settings.",
					);
				} finally {
					setSaving(false);
				}
			}}
		>
			<div className="hub-card">{row("ollama")}</div>
			<h2 className="hub-heading">Cloud providers</h2>
			<div className="hub-card divide-y">
				{providers.filter((name) => name !== "ollama").map(row)}
			</div>
			{settings && (
				<>
					<label htmlFor="hub-ai-model" className="block space-y-2 text-sm">
						<span>Model</span>
						<Input
							id="hub-ai-model"
							className="h-11"
							value={model}
							onChange={(event) => {
								setModel(event.target.value);
								setAllow(false);
							}}
							required
							maxLength={150}
						/>
					</label>
					{provider === "ollama" ? (
						<p className="text-sm text-muted-foreground">
							Endpoint · {settings.ollamaOrigin}
						</p>
					) : (
						<div key={provider} className="space-y-3 text-sm">
							{settings.canSaveKey && !clearKey ? (
								<label htmlFor="hub-ai-key" className="block space-y-2">
									<span>{providerNames[provider]} API key</span>
									<Input
										id="hub-ai-key"
										type="password"
										autoComplete="new-password"
										className="h-11"
										name="apiKey"
										placeholder="Leave blank to keep the current key"
									/>
								</label>
							) : (
								!settings.canSaveKey && (
									<p>Set ANCHARR_MASTER_KEY on the hub to save keys.</p>
								)
							)}
							{settings.keys[provider] === "saved" && (
								<label className="flex min-h-11 items-center gap-3">
									<input
										type="checkbox"
										checked={clearKey}
										onChange={(e) => setClear(e.target.checked)}
									/>
									Remove saved key
								</label>
							)}
						</div>
					)}
					{remote && (
						<label className="flex min-h-11 items-start gap-3 text-sm">
							<input
								type="checkbox"
								className="mt-1 size-4 shrink-0 accent-primary"
								checked={allow}
								onChange={(e) => setAllow(e.target.checked)}
							/>
							Allow {providerNames[provider]} to receive chat messages, home
							inventory, operational notes and tool results outside this hub.
						</label>
					)}
				</>
			)}
			<p className="text-sm text-muted-foreground">
				Keys are encrypted on the hub. Saved keys never appear in chat.
			</p>
			{error && (
				<p role="alert" className="text-sm text-[var(--ancharr-warning)]">
					{error}
				</p>
			)}
			<Button
				disabled={!settings || saving}
				type="submit"
				className="h-12 w-full"
			>
				{saving ? "Saving…" : "Save provider"}
			</Button>
		</form>
	);
}
