import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { cuedCheck } from "./helpers/session-query-fixtures.ts";

const data = fs.mkdtempSync(path.join(tmpdir(), "lh-chat-list-isolation-"));
process.env.LH_DATA_DIR = data;
const { chatStore } = await import("../src/store/chats.ts");
const { grepSavedSessions, querySavedSessions } = await import("../src/server/session-query/evidence.ts");
const { GET: getChatRoute } = await import("../app/api/chats/[id]/route.ts");
const { PATCH: patchSideThread } = await import("../app/api/chats/[id]/side-chats/[threadId]/route.ts");
test.after(() => fs.rmSync(data, { recursive: true, force: true }));

const healthy = chatStore.createChat("Healthy session");
const reasons = () => chatStore.listUnreadableChats().files;
const phrase = "A distinct learner phrase";
const messages = [{ id: "m1", timestamp: 1, role: "user" as const, content: phrase }];
chatStore.saveMessages(healthy.id, messages);
const damaged = { ...healthy, id: "chat_damaged", title: "Damaged session", messages };
const file = path.join(data, "chats", `${damaged.id}.json`);
const chatUrl = `http://localhost/api/chats/${damaged.id}`;
function saveDamaged(value: unknown): Buffer {
	// The store reports a problem when it appears, not on every scan: start
	// each case from a readable folder.
	fs.rmSync(file, { force: true });
	chatStore.listChats();
	const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
	fs.writeFileSync(file, bytes);
	return bytes;
}

for (const sideChats of [{}, "x", [null], [false]]) {
	test(`isolates malformed sideChats: ${JSON.stringify(sideChats)}`, async (t) => {
		const logged = t.mock.method(console, "error", () => {});
		const bytes = saveDamaged({ ...damaged, sideChats });

		await t.test("the sidebar still lists the healthy session and logs the damaged one", () => {
			assert.deepEqual(chatStore.listChats().map(chat => chat.id), [healthy.id]);
			assert.match(String(logged.mock.calls[0]?.arguments[0]), /\[chat chat_damaged\].*damaged side conversations/);
			assert.deepEqual(reasons(), [{ file: "chat_damaged.json", reason: "damaged side conversations" }]);
		});
		await t.test("direct and side-resume reads return absence without rewriting", () => {
			assert.equal(chatStore.getChat(damaged.id), null);
			assert.equal(chatStore.getSideAntigravityResume(damaged.id, "thread"), undefined);
			assert.deepEqual(fs.readFileSync(file), bytes);
		});
		await t.test("session query and grep count the damaged file as a coverage gap", async () => {
			const query = await querySavedSessions("SELECT session_id FROM sessions");
			assert.deepEqual(query.rows, [[healthy.id]]);
			assert.deepEqual(query.coverage, { sessions: 1, skipped: 1, complete: false });
			const grep = await grepSavedSessions({ pattern: phrase, literal: true });
			assert.deepEqual(grep.hits.map(hit => hit.session_id), [healthy.id]);
			assert.deepEqual(grep.coverage, { ...query.coverage, scanFinished: true });
			assert.deepEqual(fs.readFileSync(file), bytes);
		});
		await t.test("a write refuses the damaged record and leaves the bytes alone", () => {
			assert.throws(() => chatStore.renameChat(damaged.id, "Renamed"), { message: `Chat not found: ${damaged.id}` });
			assert.throws(() => chatStore.saveMessages(damaged.id, messages), { message: `Chat not found: ${damaged.id}` });
			assert.equal(chatStore.updateSideChats(damaged.id, () => []), null);
			assert.deepEqual(fs.readFileSync(file), bytes);
		});
	});
}

const thread = cuedCheck.sideChats![0]!;
for (const threadMessages of [undefined, {}, [null], [false], [[]]]) {
	test(`isolates malformed side-thread messages: ${JSON.stringify(threadMessages)}`, async (t) => {
		t.mock.method(console, "error", () => {});
		const bytes = saveDamaged({ ...cuedCheck, id: damaged.id, sideChats: [{ ...thread, open: true, messages: threadMessages }] });

		await t.test("the sidebar skips the damaged chat and its direct read returns 404", async () => {
			const list = chatStore.listChats().map(chat => chat.id);
			const response = await getChatRoute(new Request(chatUrl), { params: Promise.resolve({ id: damaged.id }) });
			assert.equal(response.status, 404);
			assert.deepEqual(list, [healthy.id]);
			assert.deepEqual(reasons(), [{ file: "chat_damaged.json", reason: "damaged side conversations" }]);
			assert.equal(chatStore.getChat(damaged.id), null);
			assert.deepEqual(fs.readFileSync(file), bytes);
		});
		await t.test("closing the side thread returns 404 without rewriting the file", async () => {
			const request = new Request(`${chatUrl}/side-chats/${thread.id}`, { method: "PATCH", body: '{"open":false}' });
			const response = await patchSideThread(request, { params: Promise.resolve({ id: damaged.id, threadId: thread.id }) });
			assert.deepEqual(fs.readFileSync(file), bytes);
			assert.equal(response.status, 404);
		});
	});
}

for (const value of [null, [], 17, "x", false]) {
	test(`reads non-object JSON as absent: ${JSON.stringify(value)}`, (t) => {
		const logged = t.mock.method(console, "error", () => {});
		const bytes = saveDamaged(value);
		assert.equal(chatStore.getChat(damaged.id), null);
		assert.deepEqual(chatStore.listChats().map(chat => chat.id), [healthy.id]);
		assert.match(String(logged.mock.calls[0]?.arguments[0]), /\[chat chat_damaged\].*missing required fields/);
		assert.deepEqual(fs.readFileSync(file), bytes);
	});
}

test("a non-string updatedAt cannot blank or reorder the healthy sidebar entries", (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const older = { ...healthy, id: "chat_older", title: "Older session", updatedAt: "2000-01-01T00:00:00.000Z" };
	const olderFile = path.join(data, "chats", `${older.id}.json`);
	fs.writeFileSync(olderFile, JSON.stringify(older));
	t.after(() => fs.rmSync(olderFile));
	const bytes = saveDamaged({ ...damaged, updatedAt: 17 });
	assert.deepEqual(chatStore.listChats().map(chat => chat.id), [healthy.id, older.id]);
	assert.match(String(logged.mock.calls[0]?.arguments[0]), /\[chat chat_damaged\].*missing required fields/);
	assert.deepEqual(fs.readFileSync(file), bytes);
});

test("a chat with Antigravity replies is summarized afresh; every other summary is cached", () => {
	const reply = (provider: string) => ({
		id: "m2", timestamp: 2, role: "assistant" as const, api: "openai-responses" as const, provider, model: "synthetic", stopReason: "toolUse" as const,
		content: [{ type: "toolCall" as const, id: "call", name: "quiz", arguments: { question: "Why?", options: [{ label: "Yes" }, { label: "No" }], correctAnswer: "Yes", explanation: "Because." } }],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	const native = chatStore.createChat("Native"), ordinary = chatStore.createChat("Ordinary");
	try {
		for (const [chat, provider] of [[native, "antigravity"], [ordinary, "openai"]] as const) chatStore.saveMessages(chat.id, [...messages, reply(provider)]);
		const projected: string[] = [];
		let settled = false;
		const pending = () => {
			const list = chatStore.listChats(record => { projected.push(record.id); return settled && record.id === native.id ? messages : record.messages; });
			return [native.id, ordinary.id].map(id => list.find(chat => chat.id === id)?.pendingQuestion);
		};
		assert.deepEqual(pending(), [true, true]);
		settled = true; // The live projection changes without a write to the file.
		projected.length = 0;
		assert.deepEqual(pending(), [false, true]);
		assert.deepEqual(projected, [native.id]);
	} finally {
		chatStore.deleteChat(native.id); chatStore.deleteChat(ordinary.id);
	}
});
