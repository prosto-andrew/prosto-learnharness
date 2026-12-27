/**
 * `npm test` must never hand the suite the developer's own key file: without
 * LH_AUTH_FILE, config.ts falls back to auth.json in the repo root.
 *
 * Runs a copy of the real launcher in a throwaway root that holds a planted
 * auth.json. A stand-in for tsx records what the tests would have received, so
 * the real key files stay out of reach even when the launcher is wrong.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../scripts/run-tests.mjs", import.meta.url));

const RECORDER = `
import fs from "node:fs";
import path from "node:path";
const file = process.env.LH_AUTH_FILE;
fs.writeFileSync("seen.json", JSON.stringify({
	file,
	dataDir: process.env.LH_DATA_DIR,
	text: file && fs.readFileSync(file, "utf8"),
	folder: file && fs.readdirSync(path.dirname(file)),
}));
process.exit(Number(process.env.FIXTURE_EXIT ?? 0));
`;

interface Seen { file?: string; dataDir?: string; text?: string; folder?: string[] }

function withLauncher(test: (fixture: {
	root: string;
	tmp: string;
	run: (env: Record<string, string | undefined>) => { status: number | null; seen: Seen };
}) => void) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-run-tests-"));
	const tmp = path.join(root, "tmp");
	const write = (relative: string, content: string) => {
		const file = path.join(root, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	};
	try {
		fs.mkdirSync(tmp);
		write("scripts/run-tests.mjs", fs.readFileSync(launcher, "utf8"));
		write("node_modules/tsx/dist/cli.mjs", RECORDER);
		write("tests/sample.test.ts", "");
		write("auth.json", JSON.stringify({ OPENROUTER_API_KEY: "planted-key" }));
		test({ root, tmp, run: (env) => {
			const result = spawnSync(process.execPath, [path.join(root, "scripts", "run-tests.mjs")], {
				cwd: root, encoding: "utf8", timeout: 20_000,
				env: { ...process.env, LH_DATA_DIR: undefined, LH_AUTH_FILE: undefined, TMPDIR: tmp, TMP: tmp, TEMP: tmp, ...env },
			});
			const record = path.join(root, "seen.json");
			assert.ok(fs.existsSync(record), `the launcher did not start the tests: ${result.stderr}`);
			return { status: result.status, seen: JSON.parse(fs.readFileSync(record, "utf8")) as Seen };
		} });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

describe("npm test key file", () => {
	for (const [name, value] of [["unset", undefined], ["empty", ""]] as const) {
		it(`is an empty temporary one in its own folder when LH_AUTH_FILE is ${name}`, () => {
			withLauncher(({ tmp, run }) => {
				const { status, seen } = run({ LH_AUTH_FILE: value });
				assert.equal(status, 0);
				assert.ok(seen.file, "the tests got no LH_AUTH_FILE, so they would read auth.json in the repo root");
				assert.deepEqual(JSON.parse(seen.text ?? ""), {});
				assert.equal(path.dirname(path.dirname(seen.file)), tmp);
				// The app looks for *-credentials.json beside this file.
				assert.deepEqual(seen.folder, ["auth.json"]);
				assert.notEqual(path.dirname(seen.file), seen.dataDir);
				assert.deepEqual(fs.readdirSync(tmp), [], "temporary folders are removed after the run");
			});
		});
	}

	it("is removed after a failed run, whose exit code is kept", () => {
		withLauncher(({ tmp, run }) => {
			const { status, seen } = run({ FIXTURE_EXIT: "3" });
			assert.equal(status, 3);
			assert.ok(seen.file, "the tests got no LH_AUTH_FILE, so they would read auth.json in the repo root");
			assert.deepEqual(fs.readdirSync(tmp), []);
		});
	});

	it("is the caller's own when LH_AUTH_FILE is set, and is left alone", () => {
		withLauncher(({ root, tmp, run }) => {
			const chosen = path.join(root, "chosen", "keys.json");
			fs.mkdirSync(path.dirname(chosen));
			fs.writeFileSync(chosen, '{"KEEP":"me"}');
			const { status, seen } = run({ LH_AUTH_FILE: chosen });
			assert.equal(status, 0);
			assert.equal(seen.file, chosen);
			assert.equal(fs.readFileSync(chosen, "utf8"), '{"KEEP":"me"}');
			assert.deepEqual(fs.readdirSync(path.dirname(chosen)), ["keys.json"]);
			assert.deepEqual(fs.readdirSync(tmp), []);
		});
	});
});
