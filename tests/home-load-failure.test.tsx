/** The home views when the chats folder cannot be read: the reads answer 500
 *  with a JSON error, and the last good numbers stay instead of a crash. */
import React, { act, type ReactNode } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { GraphCanvasRenderer } from "../components/graph-canvas.ts";
import { GraphView } from "../components/graph-view.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { MinimalHome } from "../components/minimal-home.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { graphCostSummary } from "../src/core/cost-summary.ts";
import { DEFAULT_THEME } from "../src/core/index.ts";

(globalThis as Record<string, unknown>).React = React;

const snapshot = { nodes: [], propositions: [], chains: [], edges: [], logicalEdges: [], impLinks: [], clusters: [], nodeSessions: {}, sessions: {}, fileSources: {}, positions: {} };
const stage = { model: "fixture:model", steps: [{ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }] };
const costs = graphCostSummary({ chats: [], sources: [{ filePath: "notes.md", extractions: [
	{ startedAt: 1, at: "2026-12-01T00:00:00.000Z", durationMs: 1, stages: { extractor: stage, auditor: stage } },
] }] }, () => 0.5);

const views: [name: string, view: ReactNode, kept: RegExp[]][] = [
	["the minimal home", <MinimalHome key="minimal" />, [/\$1\.00/, /1 teaching session/]],
	["the graph", <GraphView key="graph" />, [/\$1\.00/]],
];
for (const [name, view, kept] of views) it(`${name} keeps its last numbers when a read fails`, async (t) => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	let healthy = true;
	const globals = {
		window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent,
		Element: dom.window.Element, Node: dom.window.Node, SVGElement: dom.window.SVGElement,
		navigator: { maxTouchPoints: 0, userAgent: "fixture" }, IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class { observe() {} disconnect() {} }, Path2D: class {}, localStorage: { getItem: () => null, setItem() {} },
		requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
		getComputedStyle: () => ({ fontFamily: "fixture-mono", getPropertyValue: () => "#000000" }),
		fetch: async (input: unknown) => {
			switch (String(input)) {
				case "/api/themes": return Response.json({ themes: [] });
				case "/api/graph": return Response.json(snapshot);
				case "/api/graph/render-settings": return Response.json({});
				case "/api/graph/status": return Response.json({ runs: [] });
				case "/api/graph/costs": if (healthy) return Response.json(costs); break;
				case "/api/chats": if (healthy) return Response.json({ chats: [{ id: "c", kind: "teach" }] }); break;
			}
			return Response.json({ error: "Couldn't load chats" }, { status: 500 });
		},
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	Object.defineProperty(Object.getPrototypeOf(dom.document.createElement("canvas")), "getContext", { configurable: true, value: () => ({
		setTransform() {}, fillRect() {}, getImageData: () => ({ data: [0, 0, 0, 255] }),
	}) });
	for (const method of ["setData", "setSettings", "setVisible", "setRegionTuning", "setPhysicsTuning"] as const) t.mock.method(GraphCanvasRenderer.prototype, method, () => {});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
	const text = () => document.querySelector("#root")!.textContent!;
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	try {
		await act(async () => {
			root.render(<InteractionLayersProvider><ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
				<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>{view}</AppearanceProvider>
			</ServerEventsProvider></InteractionLayersProvider>);
			await settle();
		});
		for (const number of kept) assert.match(text(), number);
		healthy = false;
		await act(async () => { window.dispatchEvent(new dom.window.CustomEvent("lh:graph-revision", { detail: {} })); await settle(); });
		for (const number of kept) assert.match(text(), number);
	} finally {
		await act(async () => root.unmount());
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
		}
	}
});
