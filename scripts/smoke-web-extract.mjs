/**
 * OFFLINE gate for web_fetch's page reader: run the shipped worker with every
 * module confined to the standalone payload, so a package missing from
 * next.config.ts's outputFileTracingIncludes fails here and not in a lesson.
 *
 * node scripts/smoke-web-extract.mjs [--standalone <dir>] [--runtime <Node/Electron>]
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { probeEnv } from "./smoke-demo-runtime.mjs";

export function verifyWebExtract(standalone, runtime = process.execPath) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-web-extract-"));
	try {
		const result = spawnSync(runtime, [fileURLToPath(import.meta.url), "--probe", path.resolve(standalone)], {
			cwd: home,
			env: { ...probeEnv(process.env, home), ELECTRON_RUN_AS_NODE: "1" },
			encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024,
		});
		assert.ok(result.status === 0 && !result.error, `web page reader probe failed (${result.error?.message ?? result.status}):\n${result.stdout ?? ""}${result.stderr ?? ""}`);
		process.stdout.write(result.stdout);
	} finally { fs.rmSync(home, { recursive: true, force: true }); }
}

/** The worker under a module hook: hooks do not reach worker threads, so it is
 *  installed inside the thread before the shipped file is imported. */
function read(root, message) {
	const worker = new Worker(`
		const { parentPort, workerData } = require("node:worker_threads");
		const fs = require("node:fs"), path = require("node:path"), { fileURLToPath } = require("node:url");
		require("node:module").registerHooks({ resolve(specifier, context, next) {
			const found = next(specifier, context);
			if (found.url.startsWith("file:")) {
				const relative = path.relative(workerData.root, fs.realpathSync(fileURLToPath(found.url)));
				if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("dependency escaped standalone payload: " + found.url);
			}
			return found;
		} });
		import(workerData.entry).then(() => parentPort.postMessage("ready"));
	`, { eval: true, workerData: { root, entry: pathToFileURL(path.join(root, "src/agent/web-extract/extract-worker.mjs")).href } });
	return new Promise((resolve, reject) => {
		worker.once("error", reject);
		worker.once("exit", (code) => reject(new Error(`page reader exited before replying: ${code}`)));
		worker.on("message", (reply) => { if (reply === "ready") worker.postMessage(message); else resolve(reply); });
	}).finally(() => worker.terminate());
}

async function probe(standalone) {
	const root = fs.realpathSync(standalone);
	const html = `<html><head><title>Smoke</title></head><body><article>${"<p>A paragraph with <b>bold</b> text, commas, and &amp;.</p>".repeat(20)}</article></body></html>`;
	const article = await read(root, { html, plain: false });
	assert.equal(article.error, undefined);
	assert.equal(article.result.title, "Smoke");
	assert.match(article.result.content, /A paragraph with \*\*bold\*\* text, commas, and &\./);
	const plain = await read(root, { html, plain: true });
	assert.equal(plain.error, undefined);
	assert.match(plain.result.content, /A paragraph with bold text, commas, and &\./);
	console.log("[smoke-web-extract] shipped page reader: article and plain text, modules confined to the payload");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const value = (name, fallback) => (args.includes(name) ? path.resolve(args[args.indexOf(name) + 1]) : fallback);
	const run = async () => (args[0] === "--probe" ? probe(args[1])
		: verifyWebExtract(value("--standalone", path.resolve(import.meta.dirname, "../.next/standalone")), value("--runtime", process.execPath)));
	run().catch((error) => { console.error(`[smoke-web-extract] FAIL: ${error.stack ?? error}`); process.exitCode = 1; });
}
