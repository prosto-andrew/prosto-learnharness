/**
 * Hardened second layer for chat diagrams (components/mermaid-render.ts).
 *
 * Pele escapes diagram text itself, but its SVG reaches the page through
 * dangerouslySetInnerHTML (md-blocks.tsx, session-overlay.tsx), the CSP allows
 * inline script, and Pele inserts the `math` resolver's markup (Temml MathML)
 * without filtering. Mermaid used to run DOMPurify; this allowlist replaces
 * that layer so one escaping bug in Pele or Temml cannot run script or load a
 * remote resource.
 *
 * Pure string → string (hast-util-from-html → hast-util-sanitize →
 * hast-util-to-html), so the server render and the browser render produce the
 * same markup. The allowlist is exactly what Pele 1.13 writes with
 * `images: false` and `links: false` (its bundle plus a render of every diagram
 * kind), and presentation MathML from Temml: no <a>, <image>, <use>, <style>,
 * <script> or animation, no event handlers or href, foreignObject only as
 * Pele's `pele-math` wrapper, and url() only as a local `#fragment` (Pele's
 * sankey gradients). Anything else is dropped, the rest of the diagram stays.
 * tests/diagram-sanitize.test.ts pins both the removals and that ordinary
 * diagrams of every kind come through unchanged — a Pele/Temml upgrade that
 * emits something new fails it there first.
 */

import { fromHtml } from "hast-util-from-html";
import { sanitize, type Schema } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";

type Root = ReturnType<typeof fromHtml>;
type RootContent = Root["children"][number];
type Element = Extract<RootContent, { type: "element" }>;

const SVG_NS = "http://www.w3.org/2000/svg";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const MATHML_NS = "http://www.w3.org/1998/Math/MathML";

const SVG_TAGS = ["svg", "g", "path", "rect", "circle", "ellipse", "polygon", "text", "tspan", "title", "desc", "defs", "linearGradient", "stop", "foreignObject"];
/** hast property names of the attributes Pele writes on SVG elements. */
const SVG_PROPS = [
	"ariaDescribedBy", "ariaHidden", "ariaLabelledBy", "ariaRoleDescription", "baselineShift", "className", "color", "cx", "cy", "d",
	"dataIcon", "dataId", "fill", "fillOpacity", "fontFamily", "fontSize", "fontStyle", "fontWeight", "gradientUnits", "height", "id",
	"offset", "opacity", "overflow", "pointerEvents", "points", "preserveAspectRatio", "r", "role", "rx", "ry", "stopColor", "stroke",
	"strokeDashArray", "strokeLineCap", "strokeLineJoin", "strokeWidth", "style", "textAnchor", "textDecoration", "transform",
	"viewBox", "width", "x", "x1", "x2", "y", "y1", "y2", "xmlSpace",
];
/** Presentation MathML (no maction, semantics or annotations). */
const MATH_TAGS = [
	"math", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace", "mpadded", "mphantom", "mstyle", "menclose", "merror", "mfrac", "msqrt",
	"mroot", "msub", "msup", "msubsup", "munder", "mover", "munderover", "mmultiscripts", "mprescripts", "none", "mtable", "mtr", "mtd",
];
const MATH_PROPS = [
	"accent", "accentunder", "className", "columnalign", "columnlines", "columnspacing", "depth", "dir", "displaystyle", "fence", "form",
	"frame", "framespacing", "height", "largeop", "linethickness", "lspace", "mathbackground", "mathcolor", "mathsize", "mathvariant",
	"maxsize", "minsize", "movablelimits", "notation", "rowalign", "rowlines", "rowspacing", "rspace", "scriptlevel", "separator",
	"stretchy", "style", "symmetric", "voffset", "width",
];

const each = <T>(tags: string[], value: T) => Object.fromEntries(tags.map((tag) => [tag, value]));
const SHARED: Pick<Schema, "strip" | "clobber" | "clobberPrefix" | "protocols" | "required" | "allowComments" | "allowDoctypes"> = {
	strip: ["script", "style", "annotation", "annotation-xml"],
	// Pele prefixes its own ids (idPrefix); clobber prefixes would break
	// aria-labelledby and url(#…) references inside the diagram.
	clobber: [],
	clobberPrefix: "",
	protocols: {},
	required: {},
	allowComments: false,
	allowDoctypes: false,
};
const MATH_ATTRIBUTES = { ...each(MATH_TAGS, MATH_PROPS), math: [...MATH_PROPS, ["xmlns", MATHML_NS]] } as Schema["attributes"];

const SVG_SCHEMA: Schema = {
	...SHARED,
	tagNames: [...SVG_TAGS, "div", ...MATH_TAGS],
	attributes: {
		...each(SVG_TAGS, SVG_PROPS),
		svg: [...SVG_PROPS, ["xmlns", SVG_NS]],
		foreignObject: [...SVG_PROPS.filter((p) => p !== "className"), ["className", "pele-math"]],
		div: [["xmlns", XHTML_NS], "style"],
		...MATH_ATTRIBUTES,
	},
	ancestors: {
		...each(SVG_TAGS.filter((tag) => tag !== "svg"), ["svg"]),
		div: ["foreignObject"],
		math: ["div"],
		...each(MATH_TAGS.filter((tag) => tag !== "math"), ["math"]),
	},
};
const MATH_SCHEMA: Schema = {
	...SHARED,
	tagNames: MATH_TAGS,
	attributes: MATH_ATTRIBUTES,
	ancestors: each(MATH_TAGS.filter((tag) => tag !== "math"), ["math"]),
};

const LOCAL_URL = /^\s*['"]?#[A-Za-z_][\w:.-]*['"]?\s*$/;
const remoteUrl = (value: string) => [...value.matchAll(/url\s*\(([^)]*)\)?/gi)].some((m) => !LOCAL_URL.test(m[1] ?? ""));
const valueText = (value: unknown) => (Array.isArray(value) ? value.join(" ") : String(value));

/** A property value the browser would read as script, a remote resource or escaped CSS. */
function unsafeValue(name: string, value: unknown): boolean {
	// data-* and aria-* values are inert text (diagram text lands in data-id).
	if (/^(data|aria)[A-Z]/.test(name)) return false;
	const text = valueText(value);
	if (/javascript\s*:/i.test(text) || remoteUrl(text)) return true;
	return name === "style" && /\\|expression\s*\(|@import/i.test(text);
}

function isPeleMath(node: Element): boolean {
	const classes = node.properties?.className;
	return Array.isArray(classes) ? classes.includes("pele-math") : classes === "pele-math";
}

/** Drop unsafe values, and any foreignObject that is not Pele's math wrapper (with its contents). */
function filterValues(parent: Root | Element): void {
	parent.children = parent.children.filter((child) => !(child.type === "element" && child.tagName === "foreignObject" && !isPeleMath(child))) as typeof parent.children;
	for (const child of parent.children) {
		if (child.type !== "element") continue;
		for (const [name, value] of Object.entries(child.properties ?? {})) {
			if (unsafeValue(name, value)) delete child.properties[name];
		}
		filterValues(child);
	}
}

function clean(markup: string, root: string, schema: Schema): string {
	const tree = fromHtml(markup, { fragment: true });
	// Only the expected root element(s) survive: no stray text, comments or HTML around them.
	tree.children = tree.children.filter((child): child is RootContent => child.type === "element" && child.tagName === root);
	const safe = sanitize(tree, schema) as Root;
	filterValues(safe);
	return toHtml(safe);
}

/** Clean one Pele diagram SVG (inline block and focus overlay both pass through renderMermaid). */
export function sanitizeDiagramSvg(svg: string): string {
	return clean(svg, "svg", SVG_SCHEMA);
}

/** Clean one Temml MathML string before it is measured in the page or handed to Pele. */
export function sanitizeDiagramMath(mathml: string): string {
	return clean(mathml, "math", MATH_SCHEMA);
}
