/**
 * Second layer for chat diagrams (hardened). Pele escapes diagram text itself,
 * but its SVG reaches the page through dangerouslySetInnerHTML, and Pele
 * inserts the `math` resolver's markup (Temml) without filtering. Mermaid used
 * to run DOMPurify; components/diagram-sanitize.ts is the allowlist that
 * replaces it, on the server and in the browser alike.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fromHtml } from "hast-util-from-html";
import { parseHTML } from "linkedom";
import { render as renderPele } from "pele";
import temml from "temml";
import { PELE_RENDER_OPTIONS, renderMermaid } from "../components/mermaid-render.ts";
import { sanitizeDiagramMath, sanitizeDiagramSvg } from "../components/diagram-sanitize.ts";

type Node = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[] };

const DANGEROUS_TAGS = new Set([
	"script", "style", "iframe", "object", "embed", "img", "image", "a", "use", "animate", "set", "animatemotion",
	"animatetransform", "link", "meta", "base", "form", "input", "button", "textarea", "video", "audio", "source",
	"frame", "frameset", "maction", "annotation-xml", "annotation",
]);
const valueOf = (v: unknown) => (Array.isArray(v) ? v.join(" ") : String(v));
const nonFragmentUrl = (v: string) => [...v.matchAll(/url\s*\(([^)]*)\)?/gi)].some((m) => !/^\s*['"]?#[A-Za-z_][\w:.-]*['"]?\s*$/.test(m[1] ?? ""));

/** Everything in a fragment that could run script or fetch a resource once inserted with innerHTML. */
function dangers(markup: string, { svgRoot = true } = {}): string[] {
	const found: string[] = [];
	const tree = fromHtml(markup, { fragment: true }) as unknown as Node;
	const top = (tree.children ?? []).filter((c) => c.type === "element");
	if (svgRoot && (top.length > 1 || (top.length === 1 && top[0]!.tagName !== "svg"))) found.push(`top level: ${top.map((c) => c.tagName).join(",")}`);
	const walk = (node: Node, inForeign: boolean) => {
		for (const child of node.children ?? []) {
			if (child.type === "comment") found.push("comment");
			if (child.type !== "element") continue;
			const tag = child.tagName!;
			if (DANGEROUS_TAGS.has(tag.toLowerCase())) found.push(`<${tag}>`);
			if (tag === "foreignObject" && !valueOf(child.properties?.className ?? "").split(" ").includes("pele-math")) found.push("foreignObject without pele-math");
			if (tag === "div" && !inForeign) found.push("<div> outside foreignObject");
			for (const [name, raw] of Object.entries(child.properties ?? {})) {
				const value = valueOf(raw);
				if (/^on/i.test(name)) found.push(`${name} on <${tag}>`);
				if (["href", "xLinkHref", "src", "action", "formAction", "srcSet", "poster"].includes(name)) found.push(`${name} on <${tag}>`);
				// data-* / aria-* values are inert text (the browser never reads them as URLs or CSS,
				// and the app does not read diagram data-id), so diagram text may land there as is.
				if (/^(data|aria)[A-Z]/.test(name)) continue;
				if (nonFragmentUrl(value) || /javascript\s*:|expression\s*\(|@import/i.test(value)) found.push(`${name}="${value.slice(0, 50)}" on <${tag}>`);
			}
			walk(child, inForeign || tag === "foreignObject");
		}
	};
	walk(tree, false);
	return found;
}

/** A comparable outline of a fragment: every element with its sorted properties, and every text. */
function outline(markup: string): string[] {
	const lines: string[] = [];
	const walk = (node: Node, depth: number) => {
		for (const child of node.children ?? []) {
			if (child.type === "text") lines.push(`${depth}#${child.value}`);
			if (child.type !== "element") continue;
			const props = Object.entries(child.properties ?? {}).map(([k, v]) => [k, valueOf(v)]).sort(([a], [b]) => a!.localeCompare(b!));
			lines.push(`${depth}<${child.tagName}> ${JSON.stringify(props)}`);
			walk(child, depth + 1);
		}
	};
	walk(fromHtml(markup, { fragment: true }) as unknown as Node, 0);
	return lines;
}

const PAYLOADS = {
	img: "<img src=x onerror=alert(1)>",
	svgOnload: '"><svg onload=alert(1)>',
	textBreak: "</text><script>alert(1)</script>",
	mmdEntity: "#lt;img src=x onerror=alert(1)#gt;",
	htmlEntity: "&lt;img src=x onerror=alert(1)&gt;",
	mdLink: "[x](javascript:alert(1))",
	anchor: '<a href="javascript:alert(1)">x</a>',
	style: "<style>*{background:url(https://evil.example/x)}</style>",
	squote: "' onmouseover='alert(1)",
	comment: "--><script>alert(1)</script>",
	foreign: "<foreignObject><div onclick=alert(1)>x</div></foreignObject>",
	texHref: "$$\\href{javascript:alert(1)}{x}$$",
	texText: "$$\\text{</math><img src=x onerror=alert(1)>}$$",
};
const q = (s: string) => s.replace(/"/g, "#quot;");
const TEMPLATES: Array<[string, (p: string) => string]> = [
	["flowchart node", (p) => `flowchart LR\nA["${q(p)}"] --> B`],
	["flowchart bare node", (p) => `flowchart LR\nA[${p}] --> B`],
	["flowchart edge", (p) => `flowchart LR\nA -->|${p}| B`],
	["flowchart markdown", (p) => `flowchart LR\nA["\`**b** ${q(p)}\`"] --> B`],
	["subgraph", (p) => `flowchart LR\nsubgraph S["${q(p)}"]\nA\nend`],
	["sequence", (p) => `sequenceDiagram\nparticipant A as ${p}\nA->>B: ${p}\nNote over A: ${p}`],
	["class", (p) => `classDiagram\nclass Animal {\n  +${p}\n}`],
	["state", (p) => `stateDiagram-v2\nstate "${q(p)}" as S1\n[*] --> S1: ${p}`],
	["er", (p) => `erDiagram\nCUSTOMER ||--o{ ORDER : "${q(p)}"`],
	["pie", (p) => `pie title ${p}\n"${q(p)}" : 1`],
	["gantt", (p) => `gantt\ntitle ${p}\nsection ${p}\n${p} :a1, 2024-01-01, 3d`],
	["mindmap", (p) => `mindmap\n  root((${p}))\n    child[${p}]`],
	["timeline", (p) => `timeline\ntitle ${p}\n2024 : ${p}`],
	["xychart", (p) => `xychart-beta\ntitle "${q(p)}"\nx-axis ["${q(p)}", b]\nbar [1, 2]`],
	["sankey", (p) => `sankey-beta\n"${p.replace(/"/g, '""')}",B,10`],
];
const DIRECTIVES = [
	"flowchart LR\nA --> B\nclassDef bad fill:#f00,stroke:url(https://evil.example/x)\nclass A bad",
	"flowchart LR\nA --> B\nclassDef bad fill:red;}</style><script>alert(1)</script>\nclass A bad",
	"flowchart LR\nA --> B\nstyle A fill:red,background-image:url(javascript:alert(1))",
	'flowchart LR\nA --> B\nclick A "javascript:alert(1)"',
	'flowchart LR\nA --> B\nclick A href "https://evil.example" _blank',
	'%%{init: {"themeCSS": ".node{background:url(https://evil.example/x)}"}}%%\nflowchart LR\nA --> B',
	'flowchart LR\nA@{ img: "https://evil.example/x.png", label: "pic", w: 60, h: 60 }',
	"flowchart LR\naccTitle: <img src=x onerror=alert(1)>\naccDescr: </desc><script>alert(1)</script>\nA --> B",
];

describe("chat diagrams: the hardened second layer (components/diagram-sanitize.ts)", () => {
	it("hostile diagram text across diagram kinds never yields script, handlers or remote resources", () => {
		let rendered = 0;
		for (const [kind, template] of TEMPLATES) {
			for (const [name, payload] of Object.entries(PAYLOADS)) {
				const { svg } = renderMermaid(template(payload), undefined, "x");
				if (!svg) continue; // a parse error renders as text, not SVG
				rendered++;
				assert.deepEqual(dangers(svg), [], `${kind} / ${name}`);
			}
		}
		for (const source of DIRECTIVES) {
			const { svg } = renderMermaid(source, undefined, "x");
			if (svg) { rendered++; assert.deepEqual(dangers(svg), [], source.split("\n").at(-1)); }
		}
		assert.ok(rendered > 100, `enough cases rendered to mean something (${rendered})`);
	});

	it("the SVG sanitizer removes active and remote content even if Pele ever emitted it", () => {
		const cases: Array<[string, string[], string[]]> = [
			['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><g class="pele-x" onclick="alert(1)"><path d="M0 0" onmouseover="x()"/></g></svg>',
				['class="pele-x"', 'd="M0 0"'], ["script", "alert", "onclick", "onmouseover"]],
			['<svg><a href="javascript:alert(1)"><text>link</text></a><image href="https://evil.example/p.png"/><use href="https://evil.example/s.svg#x"/></svg>',
				["link"], ["<a", "<image", "<use", "evil.example", "javascript"]],
			['<svg><style>@import url(https://evil.example/x.css)</style><rect width="1" style="fill:url(https://evil.example/x)"/><rect width="2" style="fill:red" fill="url(#g) var(--a)"/></svg>',
				['style="fill:red"', 'fill="url(#g) var(--a)"', 'width="1"'], ["<style", "evil.example", "@import"]],
			['<svg><rect width="1" style="fill:u\\72l(https://evil.example)"/><rect width="2" style="width:expression(alert(1))"/></svg>',
				['width="1"', 'width="2"'], ["evil.example", "expression", "style="]],
			['<svg><animate attributeName="href" to="javascript:alert(1)"/><set attributeName="onclick" to="alert(1)"/></svg>',
				["<svg"], ["animate", "<set", "javascript", "alert"]],
			['<svg><foreignObject class="pele-math"><div xmlns="http://www.w3.org/1999/xhtml" style="display:flex"><img src=x onerror=alert(1)><iframe src="https://evil.example"></iframe><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math></div></foreignObject></svg>',
				['<foreignObject class="pele-math"', 'style="display:flex"', "<mi>x</mi>"], ["<img", "onerror", "<iframe", "evil.example"]],
			['<svg><foreignObject><div onclick="alert(1)"><p>hi</p></div></foreignObject><text x="1">t</text></svg>',
				['<text x="1">t</text>'], ["<foreignObject", "onclick", "<p>", "hi"]],
			['<div><img src=x onerror=alert(1)></div><svg><text x="1">t</text></svg>',
				['<text x="1">t</text>'], ["<div", "<img", "onerror"]],
			['<svg xmlns="http://evil.example/ns" xmlns:xlink="http://www.w3.org/1999/xlink"><text x="1" xlink:href="#a">t</text><!-- note --></svg>',
				['<text x="1">t</text>'], ["evil.example", "xlink", "<!--"]],
		];
		for (const [input, keep, drop] of cases) {
			const out = sanitizeDiagramSvg(input);
			for (const k of keep) assert.ok(out.includes(k), `keeps ${k} in ${out}`);
			for (const d of drop) assert.ok(!out.includes(d), `drops ${d} from ${out}`);
			assert.deepEqual(dangers(out), [], input);
		}
	});

	it("the MathML sanitizer keeps presentation MathML only", () => {
		const out = sanitizeDiagramMath('<math xmlns="http://www.w3.org/1998/Math/MathML"><mi href="javascript:alert(1)" onclick="alert(1)">x</mi><maction actiontype="statusline"><mtext>a</mtext></maction><semantics><mi>y</mi><annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml></semantics><mtext><img src=x onerror=alert(1)>t</mtext><mstyle style="background:url(https://evil.example)" mathbackground="red"><mn>2</mn></mstyle></math>');
		for (const k of ['<math xmlns="http://www.w3.org/1998/Math/MathML">', "<mi>x</mi>", "<mi>y</mi>", "t</mtext>", 'mathbackground="red"', "<mn>2</mn>"]) assert.ok(out.includes(k), `keeps ${k} in ${out}`);
		for (const d of ["href", "onclick", "maction", "annotation", "<img", "onerror", "evil.example", "style="]) assert.ok(!out.includes(d), `drops ${d} from ${out}`);
		assert.equal(sanitizeDiagramMath('<mi>x</mi><svg onload="alert(1)"></svg>'), "", "nothing outside <math> survives");
	});

	it("ordinary diagrams of every kind and TeX labels pass through unchanged (and sanitizing is idempotent)", () => {
		// Pele's own output with the app's options and the app's Temml settings
		// (components/mermaid-render.ts): if a Pele or Temml upgrade starts
		// emitting something the allowlist lacks, this names it.
		const TEMML = { displayMode: false, xml: true, wrap: "none", trust: false, throwOnError: true, maxSize: [25, 300] } as const;
		const math = (tex: string) => ({ html: temml.renderToString(tex, TEMML as never), width: 24, height: 18 });
		const measurer = { width: (text: string, size: number) => Array.from(text).length * size * 0.55 };
		const tex = ["x^2", "\\frac{a}{b}", "\\sqrt[3]{x}", "\\sum_{i=1}^{n} i", "\\int_0^1 f(x)\\,dx", "\\hat{x}\\vec{v}", "\\mathbf{A}\\mathbb{R}\\mathcal{L}",
			"\\left(\\frac{1}{2}\\right)", "\\binom{n}{k}", "\\color{red}{x}", "\\colorbox{yellow}{y}", "\\boxed{z}", "\\cancel{q}", "\\overbrace{ab}^{c}",
			"\\underbrace{ab}_{c}", "\\xrightarrow{f}", "\\operatorname{sin} x", "\\text{if } x", "\\begin{pmatrix}1&0\\\\0&1\\end{pmatrix}",
			"\\phantom{x}\\hspace{1em}", "\\rule{1em}{0.5em}", "\\lim_{x\\to 0}", "\\overline{AB}\\underline{c}", "a \\pmod{b}", "\\fbox{f}"];
		const sources = [
			"flowchart TD\nA[Rect] --> B(Round) --> C([Stadium]) --> D[[Sub]] --> E[(DB)] --> F((Circle))\nF --> G>Asym] --> H{Rhombus} --> I{{Hex}} --> J[/Para/] --> M(((Double)))\nA -.-> B\nA ==> C\nA --o D\nA --x E\nA <--> F\nA -- text --> G\nsubgraph S1[One]\ndirection LR\nN1 --> N2\nend\nclassDef hot fill:#f96,stroke:#333,stroke-width:2px,color:#fff\nclass A hot\nstyle B fill:#9cf,stroke-dasharray: 5 5\nlinkStyle 0 stroke:#f00,stroke-width:2px",
			'flowchart LR\nA["`**bold** and *it*`"] --> B\nA@{ shape: doc, label: "Doc" }\naccTitle: Title\naccDescr: Description',
			`flowchart LR\n${tex.map((t, i) => `T${i}["$$${t}$$"]`).join("\n")}`,
			"sequenceDiagram\nautonumber\nactor U as User\nparticipant A as Alice\nbox Aqua Group\nparticipant B as Bob\nend\nU->>A: Hi\nactivate A\nA-->>B: async\nA-xB: cross\nalt ok\nA->>B: yes\nelse no\nA->>B: no\nend\nloop every\nA->>B: ping\nend\nrect rgb(200, 220, 255)\nA->>B: in rect\nend\nNote right of B: note $$x^2$$\ndeactivate A",
			"classDiagram\nclass Animal~T~ {\n  <<interface>>\n  +String name\n  +eat(food) bool\n}\nAnimal <|-- Dog\nAnimal *-- Leg\nDog ..> Water\nnote for Dog \"good boy\"",
			"stateDiagram-v2\n[*] --> Idle\nIdle --> Busy : start\nstate Busy {\n  [*] --> A\n  A --> B\n}\nstate if_state <<choice>>\nBusy --> if_state\nif_state --> [*]\nnote right of Idle : waiting",
			'erDiagram\nCUSTOMER ||--o{ ORDER : places\nCUSTOMER {\n  string name PK "the name"\n}',
			"gantt\ntitle Plan\ndateFormat YYYY-MM-DD\nsection A\nDone :done, a1, 2024-01-01, 3d\nCrit :crit, a3, after a1, 1d\nMilestone :milestone, m1, 2024-01-08, 0d",
			'pie showData\ntitle Pets\n"Dogs" : 3\n"Cats" : 2',
			"journey\ntitle Day\nsection Work\nCode: 5: Me, You",
			'gitGraph\ncommit id: "init" tag: "v1"\nbranch dev\ncommit type: HIGHLIGHT\ncheckout main\nmerge dev',
			"mindmap\n  root((Root))\n    A[Square]\n    B))Bang((\n    C{{Hex}}",
			"timeline\ntitle History\nsection Old\n2020 : A : B",
			"quadrantChart\ntitle Q\nx-axis Low --> High\ny-axis Bad --> Good\nquadrant-1 Win\nP1: [0.3, 0.6]\nP2: [0.8, 0.2] radius: 10, color: #ff0000",
			'xychart-beta\ntitle Sales\nx-axis [jan, feb]\ny-axis "Revenue" 0 --> 10\nbar [1, 5]\nline [2, 4]',
			"sankey-beta\nA,B,10\nA,C,5\nB,D,3",
			"kanban\n  Todo\n    t1[Write]@{ ticket: T-1, priority: 'High' }\n  Done\n    t2[Ship]",
			'block-beta\ncolumns 3\na["A"] b c\nblock:grp\n  f g\nend\na --> b',
			'packet-beta\n0-15: "Source Port"\n16-31: "Destination Port"',
			"architecture-beta\ngroup api(cloud)[API]\nservice db(database)[DB] in api\nservice srv(server)[Server] in api\ndb:L -- R:srv",
			'C4Context\ntitle System\nPerson(u, "User", "desc")\nSystem(s, "Sys", "desc")\nRel(u, s, "Uses")',
			"requirementDiagram\nrequirement r1 {\nid: 1\ntext: the text\nrisk: high\nverifymethod: test\n}\nelement e1 {\ntype: sim\n}\ne1 - satisfies -> r1",
			"radar-beta\naxis a, b, c\ncurve x{1, 2, 3}",
			'treemap-beta\n"Root"\n  "A": 10\n  "B": 20',
			"venn-beta\nset A\nset B\nunion A,B",
		];
		for (const source of sources) {
			const raw = renderPele(source, { ...PELE_RENDER_OPTIONS, measurer, math, idPrefix: "d" }).svg;
			const clean = sanitizeDiagramSvg(raw);
			assert.deepEqual(outline(clean), outline(raw), source.split("\n")[0]);
			assert.equal(sanitizeDiagramSvg(clean), clean, `idempotent: ${source.split("\n")[0]}`);
		}
		for (const t of tex) {
			const raw = temml.renderToString(t, TEMML as never);
			assert.deepEqual(outline(sanitizeDiagramMath(raw)), outline(raw), t);
		}
	});

	it("renderMermaid applies both: unsafe Temml output is cleaned before the DOM probe and in the returned SVG", () => {
		const hostile = '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi onclick="alert(1)" href="javascript:alert(1)">x</mi><mtext><img src=x onerror=alert(1)></mtext></math>';
		const realRender = temml.renderToString;
		const prevDoc = globalThis.document;
		const { document: domDoc } = parseHTML("<!doctype html><html><body></body></html>");
		const proto = Object.getPrototypeOf(Object.getPrototypeOf(domDoc.createElement("div"))) as object;
		let owner: object | null = proto;
		while (owner && !Object.getOwnPropertyDescriptor(owner, "innerHTML")) owner = Object.getPrototypeOf(owner);
		const innerHTML = Object.getOwnPropertyDescriptor(owner!, "innerHTML")!;
		const elemProto = proto as { getBoundingClientRect?: () => DOMRect };
		const prevRect = elemProto.getBoundingClientRect;
		const probed: string[] = [];
		try {
			(temml as { renderToString: unknown }).renderToString = () => hostile;
			globalThis.document = domDoc as unknown as Document;
			Object.defineProperty(owner!, "innerHTML", { ...innerHTML, set(this: Element, value: string) { if (this.className === "pele-math") probed.push(value); innerHTML.set!.call(this, value); } });
			elemProto.getBoundingClientRect = () => ({ width: 30, height: 20, top: 0, left: 0, bottom: 20, right: 30, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
			const { svg, error } = renderMermaid('flowchart LR\nA["$$x$$"] --> B', "sans-serif", "w");
			assert.equal(error, null);
			assert.equal(probed.length, 1, "the post-mount probe measured the label");
			assert.deepEqual(dangers(probed[0]!, { svgRoot: false }), [], `probe markup: ${probed[0]}`);
			assert.ok(probed[0]!.includes("<mi>x</mi>"), "the math itself survives for measuring");
			assert.deepEqual(dangers(svg!), [], `returned svg: ${svg}`);
			assert.ok(svg!.includes("<mi>x</mi>"), "the math itself survives in the diagram");
		} finally {
			(temml as { renderToString: unknown }).renderToString = realRender;
			Object.defineProperty(owner!, "innerHTML", innerHTML);
			elemProto.getBoundingClientRect = prevRect;
			globalThis.document = prevDoc;
		}
	});
});

describe("damaged characters", () => {
	it("two lone low surrogates in a row do not crash the sanitizer (GHSA-wp8c-jm64-5g84)", () => {
		assert.match(sanitizeDiagramSvg("<svg><text>a\uDC00\uDC00b</text></svg>"), /^<svg><text>a[^<]*b<\/text><\/svg>$/);
	});
});
