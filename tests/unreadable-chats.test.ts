/** Session files the app cannot read are reported (list + server log), not
 *  silently dropped. Runs under an isolated LH_DATA_DIR, so every app-module
 *  import is dynamic. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { after, afterEach, it, type TestContext } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-unreadable-chats-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { GET } = await import("../app/api/chats/route.ts");
const { GET: getActivity } = await import("../app/api/activity/route.ts");
const { GET: getCosts } = await import("../app/api/graph/costs/route.ts");
const { recoverStaleJobs } = await import("../src/server/jobs.ts");
const { PATHS } = await import("../config.ts");

const write = (id: string, text: string) => fs.writeFileSync(path.join(PATHS.chats, `${id}.json`), text);
const record = (id: string, over: object = {}) =>
	JSON.stringify({ id, title: id, createdAt: "2026-01-01", updatedAt: "2026-01-01", messages: [], ...over });
const unreadable = () => {
	chatStore.listChats();
	return chatStore.listUnreadableChats().files;
};
/** Make one fs call fail. The store imports fs as a namespace, so the patched method must be re-exported. */
function patchFs(t: TestContext, method: "readdirSync" | "readFileSync" | "statSync", replacement: (...args: unknown[]) => unknown) {
	const mock = t.mock.method(fs, method, replacement as never);
	syncBuiltinESMExports();
	const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
	t.after(restore);
	return restore;
}
const fault = (code: string) => Object.assign(new Error(code), { code });

fs.mkdirSync(PATHS.chats, { recursive: true });
afterEach(() => {
	for (const name of fs.readdirSync(PATHS.chats)) fs.rmSync(path.join(PATHS.chats, name), { recursive: true, force: true });
	chatStore.listChats();
});
after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

it("names each unreadable file and why, and leaves healthy sessions out", (t) => {
	t.mock.method(console, "error", () => {});
	write("healthy", record("healthy"));
	write("broken", "{");
	write("no_fields", "null");
	write("no_id", JSON.stringify({ title: "x", createdAt: "2026-01-01", updatedAt: "2026-01-01", messages: [] }));
	write("wrong_id", record("somebody_else"));
	write("newer", record("newer", { version: 999 }));
	write("bad name", record("bad name"));
	write("bad_messages", record("bad_messages", { messages: [null] }));
	assert.deepEqual(unreadable(), [
		{ file: "bad name.json", reason: "file name doesn't match the chat id" },
		{ file: "bad_messages.json", reason: "couldn't build the summary" },
		{ file: "broken.json", reason: "invalid JSON" },
		{ file: "newer.json", reason: "written by a newer app version" },
		{ file: "no_fields.json", reason: "missing required fields" },
		{ file: "no_id.json", reason: "missing required fields" },
		{ file: "wrong_id.json", reason: "file name doesn't match the chat id" },
	]);
});

it("logs each problem once, and again only after it was fixed in between", (t) => {
	const log = t.mock.method(console, "error", () => {});
	write("flaky", "{");
	unreadable();
	unreadable();
	assert.equal(log.mock.callCount(), 1);
	assert.match(String(log.mock.calls[0]!.arguments[0]), /flaky\.json.*invalid JSON/);
	write("flaky", record("flaky"));
	assert.deepEqual(unreadable(), []);
	write("flaky", "{");
	unreadable();
	assert.equal(log.mock.callCount(), 2);
});

it("does not report a removed file", (t) => {
	t.mock.method(console, "error", () => {});
	write("gone", "{");
	unreadable();
	fs.unlinkSync(path.join(PATHS.chats, "gone.json"));
	assert.deepEqual(unreadable(), []);
});

it("GET /api/chats carries the unreadable files next to the sessions", async (t) => {
	t.mock.method(console, "error", () => {});
	write("healthy", record("healthy"));
	write("broken", "{");
	const body = await (await GET()).json();
	assert.deepEqual(body.chats.map((chat: { id: string }) => chat.id), ["healthy"]);
	assert.deepEqual(body.unreadable, { folder: PATHS.chats, files: [{ file: "broken.json", reason: "invalid JSON" }] });
});

it("does not report a file that disappears between the check and the read", (t) => {
	const log = t.mock.method(console, "error", () => {});
	write("vanishing", record("vanishing"));
	const read = fs.readFileSync;
	patchFs(t, "readFileSync", (...args) => {
		if (String(args[0]).endsWith("vanishing.json")) fs.unlinkSync(args[0] as string);
		return (read as (...a: unknown[]) => unknown)(...args);
	});
	assert.deepEqual(unreadable(), []);
	assert.equal(log.mock.callCount(), 0);
});

it("does not report a file deleted a moment ago, for which Windows answers EPERM", (t) => {
	const log = t.mock.method(console, "error", () => {});
	write("vanishing", record("vanishing"));
	const read = fs.readFileSync;
	patchFs(t, "readFileSync", (...args) => {
		if (String(args[0]).endsWith("vanishing.json")) {
			fs.unlinkSync(args[0] as string);
			throw fault("EPERM");
		}
		return (read as (...a: unknown[]) => unknown)(...args);
	});
	assert.deepEqual(unreadable(), []);
	assert.equal(log.mock.callCount(), 0);
});

it("still reports an existing file that may not be read (EPERM)", (t) => {
	const log = t.mock.method(console, "error", () => {});
	write("denied", record("denied"));
	const read = fs.readFileSync;
	patchFs(t, "readFileSync", (...args) => {
		if (String(args[0]).endsWith("denied.json")) throw fault("EPERM");
		return (read as (...a: unknown[]) => unknown)(...args);
	});
	assert.deepEqual(unreadable(), [{ file: "denied.json", reason: "couldn't read the file" }]);
	assert.equal(log.mock.callCount(), 1);
});

it("a file whose metadata cannot be read is reported as unreadable, not as a bad summary", (t) => {
	t.mock.method(console, "error", () => {});
	write("locked", record("locked"));
	const stat = fs.statSync;
	patchFs(t, "statSync", (...args) => {
		if (String(args[0]).endsWith("locked.json")) throw fault("EPERM");
		return (stat as (...a: unknown[]) => unknown)(...args);
	});
	assert.deepEqual(unreadable(), [{ file: "locked.json", reason: "couldn't read the file" }]);
});

it("an unreadable chats folder is an error, not an empty list, and is logged once until it recovers", async (t) => {
	const log = t.mock.method(console, "error", () => {});
	write("healthy", record("healthy"));
	const fail = () => patchFs(t, "readdirSync", () => { throw fault("EPERM"); });
	let restore = fail();
	assert.throws(() => chatStore.listChats(), { code: "EPERM" });
	const response = await GET();
	assert.equal(response.status, 500);
	assert.equal((await response.json()).error, "Couldn't load chats");
	assert.equal(log.mock.callCount(), 1);
	assert.match(String(log.mock.calls[0]!.arguments[0]), /chats folder/);
	restore();
	assert.deepEqual(chatStore.listChats().map((chat) => chat.id), ["healthy"]);
	restore = fail();
	assert.throws(() => chatStore.listChats(), { code: "EPERM" });
	assert.equal(log.mock.callCount(), 2);
	restore();
});

it("an unreadable chats folder fails the activity and cost reads without logging it again", async (t) => {
	const log = t.mock.method(console, "error", () => {});
	const restore = patchFs(t, "readdirSync", () => { throw fault("EPERM"); });
	for (const read of [getActivity, getCosts, getActivity, getCosts]) {
		const response = await read();
		assert.equal(response.status, 500);
		assert.deepEqual(await response.json(), { error: "Couldn't load chats" });
	}
	const wake = (globalThis as { __lhWakePipeline?: { lastSweepAt: number } }).__lhWakePipeline;
	if (wake) wake.lastSweepAt = 0;
	recoverStaleJobs();
	assert.equal(log.mock.callCount(), 1, "only the store's own line");
	restore();
	assert.equal((await getActivity()).status, 200);
	assert.equal((await getCosts()).status, 200);
});

it("any other failure of the activity and cost reads still surfaces", async (t) => {
	const broken = t.mock.method(chatStore, "listChats", () => { throw new Error("a bug"); });
	for (const read of [getActivity, getCosts]) await assert.rejects(async () => read(), /a bug/);
	broken.mock.restore(); // before the cleanup hook lists the chats
});
