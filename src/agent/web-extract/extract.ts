import path from "node:path";
import { Worker } from "node:worker_threads";

export interface ExtractedPage {
	title: string;
	content: string;
}

/** The page ran into the time, memory or stack limit. */
export class PageTooComplexError extends Error {}

/** Real pages up to 2 MB take 1-2 seconds, worker start included. Mutable for tests. */
export const pageLimits = { current: { timeoutMs: 10_000, heapMb: 512 } };

type WorkerReply = { result: ExtractedPage | null } | { error: string; tooComplex: boolean };

/** Read a fetched page in a worker that is always terminated: markdown of the
 *  article, or with `plain` all text without formatting. Null when the page
 *  has no readable article. */
export async function extractPage(html: string, { plain = false, signal }: { plain?: boolean; signal?: AbortSignal } = {}): Promise<ExtractedPage | null> {
	signal?.throwIfAborted();
	const { timeoutMs, heapMb } = pageLimits.current;
	const tooComplex = () => new PageTooComplexError(plain
		? "This page could not be read even as plain text. List it under Gaps so the learner can open it."
		: `This page is too complex to read within ${Math.round(timeoutMs / 1000)} seconds. If the source is worth it, call web_fetch again with plain: true; otherwise use another source.`);
	// Unbundled, at a cwd-relative path, like the image workers (next.config.ts
	// ships the file and its packages; the standalone server's cwd is its root).
	const worker = new Worker(path.join(/* turbopackIgnore: true */ process.cwd(), "src/agent/web-extract/extract-worker.mjs"), { resourceLimits: { maxOldGenerationSizeMb: heapMb } });
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	try {
		return await new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(tooComplex()), timeoutMs);
			abort = () => reject(new Error("Operation aborted"));
			signal?.addEventListener("abort", abort, { once: true });
			worker.once("message", (reply: WorkerReply) => {
				if ("result" in reply) resolve(reply.result);
				else reject(reply.tooComplex ? tooComplex() : new Error(reply.error));
			});
			worker.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? tooComplex() : error));
			worker.once("exit", (code) => reject(new Error(`Page reading worker exited (${code})`)));
			worker.postMessage({ html, plain });
		});
	} finally {
		clearTimeout(timer);
		if (abort) signal?.removeEventListener("abort", abort);
		await worker.terminate();
	}
}
