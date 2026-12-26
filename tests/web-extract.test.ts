/** web_fetch reads pages in a worker (src/agent/web-extract): a page built to
 *  be slow must not freeze the server, and an ordinary page must read exactly
 *  as it did in-process. Zero network: safeFetchOverride serves the pages. */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createWebTools } from "../src/agent/tools/web.ts";
import { safeFetchOverride } from "../src/agent/tools/safe-fetch.ts";
import { extractPage, pageLimits } from "../src/agent/web-extract/extract.ts";

const URL_ = "https://example.com/page";
const ARTICLE = `<html><head><title>Heat &amp; Light</title><style>p{color:red}</style></head><body>
<nav><a href="/x">Menu</a></nav>
<article><h1>Heat</h1><h2>Basics</h2>
<p>Heat flows from <strong>hot</strong> to cold, never the other way, unless work is done &mdash; that is the second law.</p>
<p>Read the <a href="https://example.com/law">full law</a>, which covers engines, fridges, and the rest of the usual examples.</p>
<ul><li>conduction</li><li>convection</li></ul>
<pre><code>Q = m * c * dT
W = Q1 - Q2</code></pre>
<p>A closing paragraph, long enough to be kept, with a few commas, so that the reader treats this as an article.</p>
</article><script>var hidden = "<p>not text</p>";</script></body></html>`;
const filler = "<p>Long enough paragraph, with commas, for readability.</p>".repeat(20);
const page = (body: string) => `<html><body><article>${filler}${body}</article></body></html>`;
const deep = (levels: number) => page("<div>".repeat(levels) + "<p>the deepest text</p>");

const serve = (html: string) => {
	safeFetchOverride.current = (async () => new Response(html, { headers: { "content-type": "text/html" } })) as typeof fetch;
};
const fetchPage = async (html: string, args: object = {}, signal?: AbortSignal) => {
	serve(html);
	const result = await createWebTools(() => null).web_fetch!.execute!("t", { url: URL_, ...args }, signal);
	return (result.content[0] as { text: string }).text;
};
/** The longest pause of this thread while `run` is under way. */
async function longestPause(run: () => Promise<unknown>): Promise<number> {
	let longest = 0;
	let last = performance.now();
	const note = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; };
	const timer = setInterval(note, 5);
	try { await run(); note(); } finally { clearInterval(timer); }
	return longest;
}
const limits = { ...pageLimits.current };
afterEach(() => { safeFetchOverride.current = undefined; pageLimits.current = { ...limits }; });

describe("web_fetch page reading", () => {
	it("a deeply nested page does not freeze the server", async () => {
		const pause = await longestPause(() => fetchPage(deep(1200)));
		assert.ok(pause < 1000, `the server thread was blocked for ${Math.round(pause)} ms`);
	});

	it("an ordinary page reads exactly as it did in-process", async () => {
		assert.equal(await fetchPage(ARTICLE), [
			"# Heat & Light", "Source: https://example.com/page (HTTP 200)", "---", "## Basics",
			"Heat flows from **hot** to cold, never the other way, unless work is done — that is the second law.",
			"Read the [full law](https://example.com/law), which covers engines, fridges, and the rest of the usual examples.",
			"*   conduction\n*   convection", "```\nQ = m * c * dT\nW = Q1 - Q2\n```",
			"A closing paragraph, long enough to be kept, with a few commas, so that the reader treats this as an article.",
		].join("\n\n"));
	});

	it("a page over the time limit is an error that suggests plain, and plain reads it", async () => {
		pageLimits.current = { ...limits, timeoutMs: 3000 };
		const failed = await fetchPage(deep(20_000));
		assert.match(failed, /^web_fetch failed for https:\/\/example\.com\/page: This page is too complex to read within 3 seconds\..*call web_fetch again with plain: true/);
		const text = await fetchPage(deep(20_000), { plain: true });
		assert.match(text, /^Source: https:\/\/example\.com\/page \(HTTP 200\)/);
		assert.match(text, /the deepest text$/);
		assert.match(await fetchPage(ARTICLE), /^# Heat & Light/, "the next page is unaffected");
	});

	it("plain keeps the text and drops tags, scripts, styles and comments", async () => {
		const page = await extractPage(ARTICLE.replace("</article>", `<!-- a <b>comment</b> --><p title="a > b">1 < 2 &amp;&amp; &lt;tag&gt; &eacute;</p><script>unclosed("<p>x</p>")`), { plain: true });
		assert.match(page!.content, /^Heat & Light\n/);
		assert.match(page!.content, /Q = m \* c \* dT\nW = Q1 - Q2/);
		assert.match(page!.content, /1 < 2 && <tag> é/);
		assert.doesNotMatch(page!.content, /color:red|comment|unclosed|hidden|a > b/);
	});

	it("a page that fails even as plain text asks to list it under Gaps", async () => {
		pageLimits.current = { ...limits, timeoutMs: 1 };
		assert.match(await fetchPage(ARTICLE, { plain: true }), /could not be read even as plain text\. List it under Gaps/);
	});

	it("a page over the memory limit is too complex, not a crash", async () => {
		pageLimits.current = { timeoutMs: 20_000, heapMb: 32 };
		assert.match(await fetchPage(page("<i></i>".repeat(400_000))), /too complex to read/);
	});

	it("Stop ends the reading at once", async () => {
		const controller = new AbortController();
		const started = performance.now();
		const reading = extractPage(deep(20_000), { signal: controller.signal });
		setTimeout(() => controller.abort(), 200);
		await assert.rejects(reading, /Operation aborted/);
		assert.ok(performance.now() - started < 3000);
		await assert.rejects(extractPage(ARTICLE, { signal: controller.signal }), "an aborted run starts no worker");
	});
});
