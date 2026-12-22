import assert from "node:assert/strict";

const base = "http://127.0.0.1:3077";
const page = await fetch(base);
assert.equal(page.status, 200);
const markup = await page.text();
const styles = [...markup.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gi)];
assert.ok(styles.length, "The server rendered no stylesheets");
for (const [tag] of styles) {
	const href = tag.match(/\bhref="([^"]+)"/i)?.[1];
	assert.ok(href, "Missing stylesheet URL");
	const url = new URL(href, base);
	assert.equal(url.origin, base);
	const css = await fetch(url, { redirect: "error" });
	assert.equal(css.status, 200, href);
	assert.match(css.headers.get("content-type") ?? "", /^text\/css\b/i);
	assert.ok((await css.text()).trim(), href);
	console.log("Verified stylesheet", href);
}
