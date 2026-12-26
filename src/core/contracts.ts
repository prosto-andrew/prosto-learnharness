/**
 * Shared contracts — the single source of truth every component codes against.
 *
 * Split by domain (src/core/contracts/): plan.ts (the session plan tree),
 * graph.ts (the global knowledge graph + its extraction pipeline), chat.ts
 * (session records + UI extension points), jobs.ts (the async sub-agent
 * protocol),  Each domain file is
 * owned outright by its stream; schema changes to a domain you don't own go
 * through master. This barrel keeps every existing import path
 * ("@/src/core" and "./contracts.ts") unchanged.
 */

export * from "./contracts/plan.ts";
export * from "./contracts/graph.ts";
export * from "./contracts/chat.ts";
export * from "./contracts/jobs.ts";
export * from "./contracts/probe.ts";
export * from "./contracts/models.ts";
export type * from "./contracts/model-catalog-http.ts";

/** Why a session file is missing from the list (shown in the sidebar as is). */
export type UnreadableChatReason =
	| "invalid JSON"
	| "missing required fields"
	| "file name doesn't match the chat id"
	| "written by a newer app version"
	| "damaged side conversations"
	| "couldn't read the file"
	| "couldn't build the summary";

/** A session file that the list had to leave out. */
export interface UnreadableChat {
	file: string;
	reason: UnreadableChatReason;
}

/** The left-out session files, and the folder on disk that holds them. */
export interface UnreadableChats {
	folder: string;
	files: UnreadableChat[];
}

/** The chats folder itself cannot be read. The store logs why, once per
 *  outage, so callers answer with a plain failure and log nothing more. */
export class ChatsFolderError extends Error {
	readonly code?: string;
	constructor(cause: unknown) {
		super("Couldn't load chats", { cause });
		this.name = "ChatsFolderError";
		this.code = (cause as { code?: string } | null)?.code;
	}
}
