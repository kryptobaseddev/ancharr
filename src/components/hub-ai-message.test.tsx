import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AssistantMessage } from "#/components/hub-ai-message";

it("renders raw HTML inert, blocks remote images and unsafe links, and preserves safe text", () => {
	const markdown = [
		"NAS pool is **healthy**.",
		"",
		'<script>alert("xss")</script>',
		"",
		'<iframe src="https://evil.test/embed"></iframe>',
		"",
		"![tracker](https://evil.test/pixel.png)",
		"[bad](javascript:alert(1)) and [docs](https://example.test/runbook)",
	].join("\n");

	const html = renderToStaticMarkup(
		<AssistantMessage text={markdown} streaming={false} />,
	);

	expect(html).toContain("<strong>healthy</strong>");
	expect(html).not.toContain("<script");
	expect(html).not.toContain("<iframe");
	expect(html).not.toContain("<img");
	expect(html).not.toContain("https://evil.test/pixel.png");
	expect(html).not.toContain("javascript:");
	expect(html).toContain("&lt;script&gt;");
	expect(html).toContain(
		'href="https://example.test/runbook" target="_blank" rel="noopener noreferrer nofollow"',
	);
});

it("keeps incomplete streaming code fences plain and escaped with an accessible copy control", () => {
	const partial = "```yaml\nservices:\n  <img src=x onerror=alert(1)>";
	const html = renderToStaticMarkup(
		<AssistantMessage text={partial} streaming={true} />,
	);

	expect(html).toContain("<pre");
	expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
	expect(html).not.toContain("<img");
	expect(html).toContain('aria-label="Copy yaml snippet"');
});
