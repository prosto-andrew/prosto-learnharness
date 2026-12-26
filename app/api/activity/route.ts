/**
 * GET /api/activity — the dock's one poll: every running background
 * process, every view (chat, home, everywhere). Composition only — the
 * feed lives in server/observability.ts; costs are projected server-side
 * through Pi's catalog and public calculator. See that module's header for why /api/jobs stays
 * chat-scoped and untouched.
 */
import { ChatsFolderError } from "@/src/core";
import { activityFeed } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	try { return Response.json(activityFeed()); }
	catch (error) {
		if (error instanceof ChatsFolderError) return Response.json({ error: error.message }, { status: 500 }); // the store logged why
		throw error;
	}
}
