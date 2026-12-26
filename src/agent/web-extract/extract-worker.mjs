// Reads one fetched page off the server thread. Page markup is untrusted, and
// Readability needs seconds to minutes for some small pages, so extract.ts
// runs this under a time and memory limit and terminates it afterwards.
import { parentPort } from "node:worker_threads";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

/** The readable article as markdown; null when the page has none. */
function article(html) {
	const { document } = parseHTML(html);
	const found = new Readability(document).parse();
	if (!found?.content) return null;
	const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
	return { title: found.title ?? "", content: turndown.turndown(found.content) };
}

const TAG = /<\/?([a-z][^\s/>]*)(?:"[^"]*"|'[^']*'|[^'">])*>/iy;
const NOT_TEXT = new Set(["script", "style", "noscript", "template", "svg"]);
const LINE = /^(?:address|article|blockquote|br|dd|div|dl|dt|figcaption|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|title|tr|ul)$/;

/** All text of the page without building a document, so nesting costs nothing. */
function plainText(html) {
	const out = [];
	let at = 0;
	while (at < html.length) {
		const open = html.indexOf("<", at);
		if (open < 0) break;
		out.push(html.slice(at, open));
		if (html.startsWith("<!--", open)) {
			const end = html.indexOf("-->", open + 4);
			at = end < 0 ? html.length : end + 3;
			continue;
		}
		if (html[open + 1] === "!" || html[open + 1] === "?") {
			const end = html.indexOf(">", open);
			at = end < 0 ? html.length : end + 1;
			continue;
		}
		TAG.lastIndex = open;
		const tag = TAG.exec(html);
		if (!tag) {
			out.push("&lt;"); // a bare "<" in the text
			at = open + 1;
			continue;
		}
		at = TAG.lastIndex;
		const name = tag[1].toLowerCase();
		if (NOT_TEXT.has(name) && html[open + 1] !== "/") {
			const close = new RegExp(`</${name}\\b[^>]*>`, "gi");
			close.lastIndex = at;
			at = close.exec(html) ? close.lastIndex : html.length;
		} else if (LINE.test(name)) out.push("\n");
	}
	out.push(html.slice(at));
	// No tags are left: this only decodes the character references.
	const text = parseHTML(`<html><body>${out.join("")}</body></html>`).document.body.textContent;
	return { title: "", content: text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim() };
}

parentPort.once("message", ({ html, plain }) => {
	try {
		parentPort.postMessage({ result: plain ? plainText(html) : article(html) });
	} catch (error) {
		// Deep nesting can also exhaust the stack.
		parentPort.postMessage({ error: String(error?.message ?? error), tooComplex: error instanceof RangeError });
	}
});
