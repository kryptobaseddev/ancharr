import type { HighlightToken } from "@tanstack/highlight/core";
import type { BlockNode, ParseOptions, UrlTransform } from "@tanstack/markdown";
import { streamingMarkdownExtension } from "@tanstack/markdown/extensions/streaming";
import { parseMarkdown } from "@tanstack/markdown/parser";
import {
	type MarkdownComponents,
	type MarkdownReactOptions,
	renderBlockReact,
} from "@tanstack/markdown/react";
import { Check, Copy } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { Button } from "#/components/ui/button";

type HighlightModule = typeof import("./hub-ai-highlight");

const safeUrlTransform: UrlTransform = (_url, kind, defaultUrl) => {
	if (kind === "image") return null;
	return /^https?:\/\//i.test(defaultUrl) ? defaultUrl : null;
};

const baseParseOptions: ParseOptions = {
	allowHtml: false,
	frontmatter: false,
	headingIds: false,
	urlTransform: safeUrlTransform,
};

const streamingParseOptions: ParseOptions = {
	...baseParseOptions,
	extensions: [streamingMarkdownExtension()],
};

const components: MarkdownComponents = {
	a({ href, children, title }) {
		if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>;
		return (
			<a
				href={href}
				title={title}
				target="_blank"
				rel="noopener noreferrer nofollow"
			>
				{children}
			</a>
		);
	},
	img({ alt }) {
		return alt ? <span>{alt}</span> : null;
	},
	table({ children }) {
		return (
			<div className="my-2 overflow-x-auto">
				<table>{children}</table>
			</div>
		);
	},
	code({ className, children }) {
		if (className?.startsWith("language-")) {
			return <code className={className}>{children}</code>;
		}
		return (
			<code className="rounded bg-background px-1.5 py-0.5 font-mono text-[0.875em] text-primary">
				{children}
			</code>
		);
	},
};

const renderOptions: MarkdownReactOptions = {
	...baseParseOptions,
	headingAnchors: false,
	components,
};

function renderTokens(
	tokens: ReadonlyArray<HighlightToken>,
	colors: HighlightModule["hubAiTokenColors"],
) {
	let offset = 0;
	return tokens.map((token) => {
		const key = `${offset}:${token.className ?? "plain"}`;
		offset += token.value.length;
		return token.className ? (
			<span key={key} style={{ color: colors[token.className] }}>
				{token.value}
			</span>
		) : (
			token.value
		);
	});
}

function CodeSnippet({
	code,
	lang,
	title,
	streaming,
}: {
	code: string;
	lang?: string;
	title?: string;
	streaming: boolean;
}) {
	const [mod, setMod] = useState<HighlightModule | null>(null);
	const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
		"idle",
	);

	useEffect(() => {
		if (streaming || mod) return;
		let active = true;
		void import("./hub-ai-highlight")
			.then((loaded) => {
				if (active) setMod(loaded);
			})
			.catch(() => {
				// Keep plain monospace fallback if lazy chunk fails to load.
			});
		return () => {
			active = false;
		};
	}, [streaming, mod]);

	useEffect(() => {
		if (copyState === "idle") return;
		const timer = window.setTimeout(() => setCopyState("idle"), 2000);
		return () => window.clearTimeout(timer);
	}, [copyState]);

	const tokens = useMemo(() => {
		if (streaming || !mod) return null;
		try {
			return mod.hubAiHighlighter.tokenize(code, { lang }).tokens;
		} catch {
			return null;
		}
	}, [code, lang, streaming, mod]);

	const label = title || lang || "text";
	const status =
		copyState === "copied"
			? "Copied"
			: copyState === "error"
				? "Copy failed"
				: "Copy";

	return (
		<div className="not-prose my-2 overflow-hidden rounded-xl border border-border bg-background">
			<div className="flex items-center justify-between gap-2 border-b border-border bg-secondary/70 px-3 py-1">
				<span className="truncate font-mono text-xs text-(--ancharr-secondary)">
					{label}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="min-h-11 px-2.5 text-xs"
					aria-label={
						copyState === "copied"
							? `Copied ${label} snippet`
							: `Copy ${label} snippet`
					}
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(code);
							setCopyState("copied");
						} catch {
							setCopyState("error");
						}
					}}
				>
					{copyState === "copied" ? (
						<Check aria-hidden className="text-primary" />
					) : (
						<Copy aria-hidden />
					)}
					{status}
				</Button>
				<span className="sr-only" aria-live="polite">
					{copyState === "idle" ? "" : `${label} snippet: ${status}`}
				</span>
			</div>
			<pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">
				<code>
					{tokens && mod ? renderTokens(tokens, mod.hubAiTokenColors) : code}
				</code>
			</pre>
		</div>
	);
}

function renderBlock(
	block: BlockNode,
	index: number,
	total: number,
	streaming: boolean,
) {
	if (block.type === "code") {
		return (
			<CodeSnippet
				key={`code:${index}`}
				code={block.value}
				lang={block.lang}
				title={block.title}
				streaming={streaming && index === total - 1}
			/>
		);
	}
	return renderBlockReact(block, renderOptions, `b:${index}`);
}

/**
 * Safely render streamed assistant Markdown and code snippets.
 * Memoized so completed messages are never re-parsed while a newer reply streams.
 */
export const AssistantMessage = memo(function AssistantMessage({
	text,
	streaming,
}: {
	text: string;
	streaming: boolean;
}) {
	const document = useMemo(() => {
		try {
			return parseMarkdown(
				text,
				streaming ? streamingParseOptions : baseParseOptions,
			);
		} catch {
			return null;
		}
	}, [text, streaming]);

	if (!document) {
		return <div className="whitespace-pre-wrap">{text}</div>;
	}

	return (
		<div className="prose prose-invert prose-sm min-w-0 max-w-none wrap-anywhere prose-a:text-primary prose-pre:bg-background">
			{document.children.map((block, index) =>
				renderBlock(block, index, document.children.length, streaming),
			)}
		</div>
	);
});
