import { Cpu, KeyRound, Layers } from "lucide-react";
import {
	type AISettings,
	type ModelSetupState,
	modelSetupState,
} from "#/lib/ai/settings";
import { Button } from "./ui/button";

export { type ModelSetupState, modelSetupState } from "#/lib/ai/settings";

const providerNames: Record<AISettings["provider"], string> = {
	ollama: "Ollama",
	anthropic: "Anthropic",
	openai: "OpenAI",
	gemini: "Google Gemini",
};

const copy: Record<ModelSetupState, string> = {
	unchosen:
		"No model is chosen yet. Hub AI stays off until you pick one, and the rest of Ancharr works without it.",
	"needs-key":
		"Add an API key for this provider, or switch to a local model. Keys are encrypted on the hub and never shown again.",
	"needs-consent":
		"This model runs outside the hub. Review what it would receive and allow it before chatting.",
	"local-ready": "Configured to run on your own Ollama server.",
	"cloud-ready":
		"Configured with your own key. Chat messages and the home context you allowed go to this provider.",
};

/**
 * Opening settings never contacts a provider. The setup check is explicit.
 */
export function ModelSetupGuide({
	heading: Heading = "h2",
	settings,
	onOpenSettings,
	onSkip,
}: {
	heading?: "h2" | "h4";
	settings: AISettings;
	onOpenSettings: () => void;
	onSkip?: () => void;
}) {
	const state = modelSetupState(settings);
	const ready = state === "local-ready" || state === "cloud-ready";
	return (
		<section className="hub-card space-y-3" aria-labelledby="model-setup">
			<Heading id="model-setup" className="hub-heading">
				{ready ? "Model" : "Choose how Hub AI runs"}
			</Heading>
			<p className="text-sm">
				{state === "unchosen"
					? copy.unchosen
					: `${providerNames[settings.provider]} · ${settings.model}. ${copy[state]}`}
			</p>
			{ready && (
				<p className="hub-caption">
					{settings.checked
						? "The last connection check passed for this model and the read-only hub briefing."
						: "To check this model, open Provider settings and select Save and test."}
				</p>
			)}
			{!ready && (
				<div className="flex flex-wrap gap-2">
					<Button type="button" className="h-11" onClick={onOpenSettings}>
						<Cpu aria-hidden />
						Use a local model
					</Button>
					<Button
						type="button"
						variant="outline"
						className="h-11"
						onClick={onOpenSettings}
					>
						<KeyRound aria-hidden />
						Use my own API key
					</Button>
					{onSkip && (
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							onClick={onSkip}
						>
							Skip for now
						</Button>
					)}
				</div>
			)}
			{!ready && onSkip && (
				<p className="hub-caption">
					You can come back any time from Provider settings below.
				</p>
			)}
		</section>
	);
}

/**
 * How to connect an agent over MCP, starting read only. Uses a placeholder,
 * never a real key, and confirms the first read from the audit log.
 */
export function McpFirstRead({
	heading: Heading = "h2",
	origin,
	lastRead,
}: {
	heading?: "h2" | "h4";
	origin: string;
	lastRead: AISettings["lastMcpRead"];
}) {
	const endpoint = `${origin}/mcp`;
	return (
		<section className="hub-card space-y-3" aria-labelledby="mcp-first-read">
			<div className="hub-row">
				<span className="hub-icon text-primary">
					<Layers aria-hidden />
				</span>
				<Heading id="mcp-first-read" className="hub-heading">
					Connect an agent, read only first
				</Heading>
			</div>
			<ol className="list-decimal space-y-2 pl-5 text-sm">
				<li>
					In Admin settings, issue a <strong>Read only</strong> MCP key. Use a
					Propose key later, only if the agent should suggest changes for you to
					approve. No key can approve changes or sign in as you.
				</li>
				<li>
					Add this MCP server to your agent:
					<pre className="mt-2 rounded-lg bg-background p-3 text-xs whitespace-pre-wrap">
						{`URL: ${endpoint}\nHeader: Authorization: Bearer <your read-only key>`}
					</pre>
				</li>
				<li>
					Ask the agent to call <code>hub_briefing</code>. It reads the briefing
					and changes nothing.
				</li>
			</ol>
			<output className="block text-sm" aria-live="polite">
				{lastRead ? (
					<>
						First read confirmed: <code>{lastRead.action}</code> at{" "}
						<time dateTime={lastRead.at}>
							{new Date(lastRead.at).toLocaleString()}
						</time>
						.
					</>
				) : (
					"Waiting for a first read. No agent has read from this hub yet."
				)}
			</output>
		</section>
	);
}
