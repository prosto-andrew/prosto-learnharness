/**
 * ChatStore — the fs JSON adapter (one file per chat in data/chats/).
 *
 * Implements core/ports.ts ChatStore; the record shapes live in
 * core/contracts.ts (ChatRecord/ChatSummary). Idioms: sync fs, tiny
 * records, id-guarded filenames, JSON with tab indentation. Wired in the
 * composition root (src/server/stores.ts); nothing else constructs it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { ChatRecord, ChatSettings, ChatSummary, ExtractionRunUsage, ImageSnapshot, PlanTree, SideChatThread, TurnUsage, UnreadableChatReason, UnreadableChats } from "../core/contracts.ts";
import { ChatsFolderError, CURRENT_CHAT_VERSION } from "../core/contracts.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { activeProblemOf, danglingQuestionOf } from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

const chatSummaries = new Map<string, { revision: string; summary: ChatSummary }>();
/** Session files the last listChats() could not read, keyed by id. */
let unreadableChats = new Map<string, UnreadableChatReason>();
/** The last listChats() could not read the folder itself. */
let folderUnreadable = false;

const CHAT_ID = /^[A-Za-z0-9_-]+$/;

function chatFile(id: string): string {
	if (!CHAT_ID.test(id)) throw new Error(`Invalid chat id: ${id}`);
	return path.join(/* turbopackIgnore: true */ PATHS.chats, `${id}.json`);
}

/** THE SILENCE LAW (push S6, 2026-10-02): chats-changed announces ONLY
 *  list-SHAPE mutations — createChat, renameChat, deleteChat (below,
 *  each emits post-write). The content writers (saveMessages,
 *  appendTurnUsage, appendExtractionUsage, saveSettings, saveTree) are
 *  DELIBERATELY SILENT: saveMessages fires per turn-persist and would
 *  spam the bus, and every list-visible change it causes (title, order,
 *  phase, busy, pendingQuestion) is already announced by turn-started /
 *  turn-settled, which the sidebar refetches on. Silence here is law,
 *  not oversight. */
function createChat(title: string, kind?: "practice"): ChatRecord {
	const now = new Date().toISOString();
	const record: ChatRecord = {
		id: `chat_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
		title: title.trim() || "Untitled session",
		createdAt: now,
		updatedAt: now,
		messages: [],
		// Practice sessions carry the marker; teach stays ABSENT (absence
		// reads as teach — pre-practice records never migrate).
		...(kind === "practice" ? { kind: "practice" as const } : {}),
	};
	fs.mkdirSync(PATHS.chats, { recursive: true });
	writeChat(record);
	emit("chats-changed", {});
	return { ...record, version: CURRENT_CHAT_VERSION }; // the in-memory twin of what landed on disk
}

/** THE WRITE CHOKE POINT (schema-versioning wave, owner 2026-10-10): every
 *  record persist goes through here and carries the CURRENT version stamp —
 *  lazy migration means existing files only get stamped on their next write.
 *  A future-version guard lives on the read side (getChat). */
function writeChat(record: ChatRecord): void {
	chatSummaries.delete(record.id);
	writeFileAtomicSync(chatFile(record.id), JSON.stringify({ ...record, version: CURRENT_CHAT_VERSION }, null, "\t"), { allowInPlaceFallback: true });
}

function readRecord(id: string): { record: ChatRecord } | { reason: UnreadableChatReason; error?: unknown } {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ chatFile(id), "utf-8");
	} catch (error) {
		return { reason: "couldn't read the file", error };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { reason: "invalid JSON", error };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { reason: "missing required fields" };
	const record = parsed as Partial<ChatRecord>;
	// Honest refusal (owner ruling 2026-10-10): a record stamped NEWER than
	// this build (the downgrade scenario) reads as absent, never misparsed —
	// the next read-modify-write must not rewrite what it doesn't understand.
	const v = record.version;
	if (typeof v === "number" && v > CURRENT_CHAT_VERSION) return { reason: "written by a newer app version" };
	if (typeof record.id !== "string" || typeof record.title !== "string" || typeof record.createdAt !== "string"
		|| typeof record.updatedAt !== "string" || !Array.isArray(record.messages)) return { reason: "missing required fields" };
	if (record.id !== id) return { reason: "file name doesn't match the chat id" };
	return { record: record as ChatRecord };
}

function getChat(id: string): ChatRecord | null {
	const read = readRecord(id);
	return "record" in read ? read.record : null;
}

function readChatSummary(id: string, unreadable: Map<string, UnreadableChatReason>): ChatSummary | null {
	const report = (reason: UnreadableChatReason, error?: unknown) => {
		unreadable.set(id, reason);
		// Every list refresh rescans: log a problem when it appears, not each time.
		if (unreadableChats.get(id) !== reason) console.error(`[chat ${id}] ${id}.json left out of the session list: ${reason}`, error ?? "");
		return null;
	};
	// Deleted between the folder listing and this read: not a problem. Windows
	// can answer EPERM for a file deleted a moment ago; unlike a file we may
	// not read, it has no metadata any more.
	const isGone = (error: unknown) => {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== "EPERM") return code === "ENOENT";
		try { return fs.statSync(/* turbopackIgnore: true */ chatFile(id), { throwIfNoEntry: false }) === undefined; }
		catch { return false; }
	};
	if (!CHAT_ID.test(id)) return report("file name doesn't match the chat id");
	let revision: string;
	try {
		const stat = fs.statSync(/* turbopackIgnore: true */ chatFile(id), { bigint: true });
		// Check disk metadata as well as local invalidation: another process
		// may replace a record while this server is running.
		revision = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch (error) {
		chatSummaries.delete(id);
		return isGone(error) ? null : report("couldn't read the file", error);
	}
	const cached = chatSummaries.get(id);
	if (cached?.revision === revision) return structuredClone(cached.summary);
	chatSummaries.delete(id);

	const read = readRecord(id);
	if (!("record" in read)) return isGone(read.error) ? null : report(read.reason, read.error);
	try {
		const { record } = read;
		const { messages, tree, turns, extractions, imageSnapshots, sideChats, ...metadata } = record;
		const summary: ChatSummary = {
			...metadata,
			kind: metadata.kind ?? "teach",
			messageCount: messages.length,
			phase: phaseAt3Lh(messages),
			pendingQuestion: danglingQuestionOf(messages) !== null,
			pendingProblem: activeProblemOf(messages) !== null,
		};
		chatSummaries.set(id, { revision, summary });
		return structuredClone(summary);
	} catch (error) {
		return report("couldn't build the summary", error);
	}
}

function listChats(): ChatSummary[] {
	let names: string[];
	try {
		fs.mkdirSync(PATHS.chats, { recursive: true });
		names = fs.readdirSync(/* turbopackIgnore: true */ PATHS.chats);
	} catch (error) {
		// Never an empty list: callers would take every session for deleted.
		if (!folderUnreadable) console.error(`[chats] couldn't read the chats folder ${PATHS.chats}:`, error);
		folderUnreadable = true;
		throw new ChatsFolderError(error);
	}
	folderUnreadable = false;
	const ids = new Set(names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)));
	for (const id of chatSummaries.keys()) if (!ids.has(id)) chatSummaries.delete(id);
	const unreadable = new Map<string, UnreadableChatReason>();
	const summaries = [...ids].map((id) => readChatSummary(id, unreadable))
		.filter((summary) => summary !== null)
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	unreadableChats = unreadable;
	return summaries;
}

function listUnreadableChats(): UnreadableChats {
	return {
		folder: PATHS.chats,
		files: [...unreadableChats]
			.map(([id, reason]) => ({ file: `${id}.json`, reason }))
			.sort((a, b) => a.file.localeCompare(b.file)),
	};
}

/** Persist the full native message list (the record IS the agent state —
 *  Wave B: replay is state.messages = record.messages). SILENT by the
 *  events law — see the SILENCE LAW comment at createChat. */
function saveMessages(id: string, messages: LhMessage[]): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Side-delivery watermarks are part of the appended native entries,
	// so input + updates commit together without mutating thread history.
	record.messages = messages;
	record.updatedAt = new Date().toISOString();
	writeChat(record);
}

/** A synchronous read/merge/write keeps concurrent worker and turn writes from losing snapshots. */
function saveImageSnapshot(id: string, snapshotId: string, image: ImageSnapshot): void {
	if (!/^[a-f0-9]{64}$/.test(snapshotId) || createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex") !== snapshotId) {
		throw new Error("Invalid image snapshot identity");
	}
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	if (record.imageSnapshots?.[snapshotId]) return;
	record.imageSnapshots = { ...record.imageSnapshots, [snapshotId]: {
		mimeType: image.mimeType, data: image.data, width: image.width, height: image.height,
	} };
	writeChat(record);
}

/** Append one usage entry to the record's turn log — idempotent per
 * turn id: each REQUEST carries its own id, so a replay of the same turn's
 * persist appends once, while continuation turns (which share a response
 *  message id) each keep their usage. */
function appendTurnUsage(id: string, entry: TurnUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.turns = record.turns?.some((t) => t.id === entry.id)
		? record.turns
		: [...(record.turns ?? []), entry];
	writeChat(record);
}

/** Append one extraction-run usage entry to the record's extractions
 * log — idempotent per startedAt: a retry that reaches the append twice
 * (abort replays) does not double-count spend. */
function appendExtractionUsage(id: string, entry: ExtractionRunUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.extractions = record.extractions?.some((r) => r.startedAt === entry.startedAt)
		? record.extractions
		: [...(record.extractions ?? []), entry];
	writeChat(record);
}

/** Persist the per-chat model/thinking settings — replace-whole (the
 * picker sends the complete object; absent = config defaults). */
function saveSettings(id: string, settings: ChatSettings): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Like saveTree: a settings tweak is not conversation activity, so it
	// deliberately does NOT bump updatedAt (sidebar order must not churn).
	record.settings = settings;
	writeChat(record);
}

/** Rename a session (the header's click-to-edit title, 2026-09-17). Like
 * saveSettings, a rename is NOT conversation activity: updatedAt stays put
 * so sidebar order never churns. Same fallback as createChat — the empty
 * string becomes "Untitled session" (the API gate rejects it first; this
 * is the honest floor for any other caller). */
function renameChat(id: string, title: string): ChatRecord {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.title = title.trim() || "Untitled session";
	writeChat(record);
	emit("chats-changed", {});
	return record;
}

/** Delete the session record file entirely (session-deletion wave 6,
 *  owner 2026-09-22). False when the id is unknown — the route turns that
 *  into a 404. The record's graph traces and jobs are the route's
 *  choreography (core/graph-deletion.ts), not the store's. */
function deleteChat(id: string): boolean {
	const file = chatFile(id);
	chatSummaries.delete(id);
	try {
		fs.unlinkSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	removeLeftoverTemps(file);
	emit("chats-changed", {});
	return true;
}

/** Persist the session plan tree (plan tools call this in execute). */
function saveTree(id: string, tree: PlanTree): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.tree = tree;
	// Deliberately does NOT bump updatedAt: tree mutations piggyback on the
	// turn's saveMessages, and sidebar ordering shouldn't churn on tree edits.
	writeChat(record);
}

/** Side-question threads (2026-11-02): one synchronous read-modify-write,
 *  so a concurrent turn's saveMessages (which re-reads the record) never
 *  loses a thread and a thread write never loses messages. Null when the
 *  chat is gone (a side answer finishing after session deletion). Silent
 *  and not conversation activity, like saveSettings. */
function updateSideChats(id: string, update: (threads: SideChatThread[]) => SideChatThread[]): SideChatThread[] | null {
	const record = getChat(id);
	if (!record) return null;
	const next = update(record.sideChats ?? []);
	if (next.length > 0) record.sideChats = next;
	else delete record.sideChats;
	writeChat(record);
	return next;
}

export const chatStore: ChatStore = {
	createChat,
	getChat,
	listChats,
	listUnreadableChats,
	saveMessages,
	saveImageSnapshot,
	saveTree,
	saveSettings,
	renameChat,
	deleteChat,
	appendTurnUsage,
	appendExtractionUsage,
	updateSideChats,
};
