import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { useChatListRefresh } from "../components/sidebar.tsx";
import { UnreadableChatsNotice } from "../components/unreadable-chats.tsx";
import type { ChatListItem, UnreadableChats } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });

async function mount(node: React.ReactNode, run: () => Promise<void>) {
	const root = createRoot(document.body);
	try {
		await act(async () => root.render(node));
		await run();
	} finally {
		await act(async () => root.unmount());
	}
}
const click = (text: string) => act(async () => {
	const button = [...document.querySelectorAll("button")].find((b) => b.textContent === text);
	assert.ok(button, `no "${text}" button`);
	button.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
});

it("shows nothing when every session file is readable", () => mount(<UnreadableChatsNotice unreadable={{ folder: "D:\\lh\\chats", files: [] }} />, async () => {
	assert.equal(document.body.textContent, "");
}));

it("counts the unreadable files and lists them with reasons on demand", () => mount(
	<UnreadableChatsNotice unreadable={{ folder: "D:\\lh\\chats", files: [{ file: "a.json", reason: "invalid JSON" }, { file: "b.json", reason: "missing required fields" }] }} />,
	async () => {
		assert.match(document.body.textContent!, /2 chats couldn't be read/);
		assert.doesNotMatch(document.body.textContent!, /a\.json/);
		await click("Details");
		assert.match(document.body.textContent!, /a\.json: invalid JSON.*b\.json: missing required fields.*The files are kept in D:\\lh\\chats\./);
		await click("Hide");
		assert.doesNotMatch(document.body.textContent!, /a\.json/);
	}));

it("says chat, not chats, for a single file", () => mount(
	<UnreadableChatsNotice unreadable={{ folder: "D:\\lh\\chats", files: [{ file: "a.json", reason: "invalid JSON" }] }} />,
	async () => { assert.match(document.body.textContent!, /1 chat couldn't be read/); }));

it("the list refresh hands over the unreadable files too", async (t) => {
	t.mock.method(globalThis, "fetch", async () => Response.json({ chats: [], unreadable: { folder: "D:\\lh\\chats", files: [{ file: "a.json", reason: "invalid JSON" }] } }));
	let refresh: (() => Promise<void>) | undefined;
	function Harness() {
		const [, setChats] = useState<ChatListItem[] | null>(null);
		const [unreadable, setUnreadable] = useState<UnreadableChats | null>(null);
		refresh = useChatListRefresh(setChats, setUnreadable);
		return <UnreadableChatsNotice unreadable={unreadable} />;
	}
	await mount(<Harness />, async () => {
		await act(async () => { await refresh!(); });
		assert.match(document.body.textContent!, /1 chat couldn't be read/);
	});
});
