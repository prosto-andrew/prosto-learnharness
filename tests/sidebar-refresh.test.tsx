import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { useChatListRefresh } from "../components/sidebar.tsx";
import type { ChatListItem } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });

it("coalesces requests during a slow refresh into one follow-up with the latest list", async (t) => {
	const first = Promise.withResolvers<Response>();
	const fetch = t.mock.method(globalThis, "fetch", () => first.promise);
	fetch.mock.mockImplementationOnce(async () => Response.json({ chats: [{ title: "Current title" }] }), 1);
	let refresh: (() => Promise<void>) | undefined;
	function Harness() {
		const [chats, setChats] = useState<ChatListItem[] | null>(null);
		refresh = useChatListRefresh(setChats);
		return <div>{chats?.[0]?.title}</div>;
	}
	const root = createRoot(document.body);
	try {
		await act(async () => root.render(<Harness />));
		assert.ok(refresh);
		const pending = refresh();
		await refresh();
		await refresh();
		assert.equal(fetch.mock.callCount(), 1);
		await act(async () => {
			first.resolve(Response.json({ chats: [{ title: "Old title" }] }));
			await pending;
		});
		assert.equal(fetch.mock.callCount(), 2);
		assert.equal(document.body.textContent, "Current title");
	} finally {
		await act(async () => root.unmount());
	}
});
