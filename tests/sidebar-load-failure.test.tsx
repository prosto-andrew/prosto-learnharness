/** The sidebar when the session list itself cannot be loaded: it says so
 *  instead of claiming there are no sessions, and keeps the last list. */
import React, { act } from "react";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { ActivityProvider } from "../components/activity-dock.tsx";
import { PluginsProvider } from "../components/plugins.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { AppShell, SidebarProvider } from "../components/sidebar.tsx";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { installModalDom } from "./modal-dom.ts";

it("reports a failed load, keeps the last list, and clears once a load succeeds", async (t) => {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const storage = { getItem: () => null, setItem() {}, removeItem() {} };
	Object.assign(dom.window, { localStorage: storage, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
	class Observer { observe() {} unobserve() {} disconnect() {} }
	Object.assign(globalThis, { React, window: dom.window, self: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
		localStorage: storage, ResizeObserver: Observer, IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true });
	const restoreModalDom = installModalDom(dom);

	const chat = { id: "c", title: "Kept session", kind: "teach", createdAt: "2026-12-01", updatedAt: "2026-12-01", messageCount: 0, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false };
	const organization = { version: 1, folders: [{ id: "f", name: "Kept folder", parentId: null, createdAt: "2026-12-01" }], placements: { c: { folderId: "f" } } };
	let healthy = false;
	t.mock.method(globalThis, "fetch", async (url: string) => {
		// The folders are read together with the sessions, so they fail together.
		if (url === "/api/graph/sources") return healthy ? Response.json({ organization, sources: [] }) : Response.json({ error: "Could not read source organization." }, { status: 500 });
		if (url !== "/api/chats") return Response.json({}, { status: 404 });
		return healthy ? Response.json({ chats: [chat], unreadable: { folder: "D:\\lh\\chats", files: [] } }) : Response.json({ error: "Couldn't load chats" }, { status: 500 });
	});
	const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, async prefetch() {} };
	// A finished turn makes the sidebar refetch its list at once.
	const reload = () => act(async () => { window.dispatchEvent(new dom.window.CustomEvent("lh:turn-state", { detail: { id: "c", running: false } })); await new Promise((resolve) => setTimeout(resolve, 5)); });
	const failure = () => document.querySelector('[data-testid="sidebar-chats-error"]')?.textContent;
	const list = () => document.querySelector('[data-testid="session-list"]')!.textContent!;

	const root = createRoot(document.querySelector("#root")!);
	try {
		await act(async () => root.render(
			<AppRouterContext.Provider value={router}><PathnameContext.Provider value="/">
				<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}><PluginsProvider>
					<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}><SidebarProvider><ActivityProvider>
						<AppShell>content</AppShell>
					</ActivityProvider></SidebarProvider></AppearanceProvider>
				</PluginsProvider></ServerEventsProvider>
			</PathnameContext.Provider></AppRouterContext.Provider>,
		));
		await reload();
		assert.equal(failure(), "Couldn't load chats");
		assert.doesNotMatch(list(), /No sessions yet|Loading/);

		healthy = true; await reload();
		assert.equal(failure(), undefined);
		assert.match(list(), /Kept folder/, "the folders come back with the sessions");
		await act(async () => (document.querySelector('[data-testid="sidebar-folder-branch-f"] button') as HTMLElement).click());
		assert.match(list(), /Kept session/);

		healthy = false; await reload();
		assert.equal(failure(), "Couldn't load chats");
		assert.match(list(), /Kept session/, "the last list stays");
	} finally {
		await act(async () => root.unmount());
		restoreModalDom();
	}
});
