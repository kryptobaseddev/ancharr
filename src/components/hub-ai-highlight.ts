import { createHighlighter } from "@tanstack/highlight/core";
import { json } from "@tanstack/highlight/languages/json";
import { plaintext } from "@tanstack/highlight/languages/plaintext";
import { shell } from "@tanstack/highlight/languages/shell";
import { yaml } from "@tanstack/highlight/languages/yaml";
import { githubDarkTheme } from "@tanstack/highlight/themes/github-dark";

/** Lazy-loaded home ops highlighter (loaded once after a fenced code block finishes). */
export const hubAiHighlighter = createHighlighter({
	fallbackLanguage: "plaintext",
	languages: [plaintext, shell, yaml, json],
});

export const hubAiTokenColors = githubDarkTheme.tokens;
