import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { classifyExit, runTests, WINDOWS_PROGRAM_NOT_FOUND } from "../src/runner.ts";
import type { CodingTests } from "../src/test-result.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "coding-runner-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDirectory = path.join(root, "plugin-data");
  const questionId = "Question-Case-Preserved";
  return { root, dataDirectory, questionId, answer: "answer" };
}

function nodeTests(source: string, args: string[] = [], code = ""): CodingTests {
  return { program: "node", args: ["-e", source, ...args], code };
}

async function assertEmptyWorkspace(dataDirectory: string, questionId: string) {
  assert.deepEqual(await readdir(path.join(dataDirectory, "test-runs", questionId)), []);
}

function isDead(pid: number): boolean {
  if (process.platform === "win32") return true;
  try { process.kill(pid, 0); }
  catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); return true; }
  // Linux may retain a killed process as a zombie until its init reaps it.
  if (process.platform === "linux") {
    const observation = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    if (observation.stdout.trim().startsWith("Z")) return true;
  }
  return false;
}

/** For the driver only: the runner waits for its exit before settling. */
function assertDead(pid: number) {
  if (!isDead(pid)) assert.fail(`Process ${pid} is still running`);
}

/** For killed descendants: nobody waits for their exit, so they may still be
 *  exiting, or be reaped between the two observations in isDead. */
async function assertDies(pid: number) {
  const deadline = Date.now() + 2000;
  while (!isDead(pid)) {
    if (Date.now() >= deadline) assert.fail(`Process ${pid} is still running`);
    await delay(20);
  }
}

async function assertTreeDies([driver, ...descendants]: number[]) {
  assertDead(driver!);
  for (const pid of descendants) await assertDies(pid);
}

async function waitForFile(file: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { return await readFile(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await delay(20);
    }
  }
  throw new Error(`Fixture did not create ${file}`);
}

const descendantSource = `
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const childCode = \`
  const {spawn} = require('node:child_process');
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: ['ignore', 'inherit', 'inherit']});
  process.send(grandchild.pid);
  setInterval(() => {}, 1000);
\`;
const child = spawn(process.execPath, ['-e', childCode], {stdio: ['ignore', 'inherit', 'inherit', 'ipc']});
child.once('message', grandchildPid => {
  const pids = JSON.stringify([process.pid, child.pid, grandchildPid]);
  process.stdout.write(pids);
  if (process.argv[1]) fs.writeFileSync(process.argv[1], pids);
  if (process.argv[2] === 'exit') process.exit(0);
});
setInterval(() => {}, 1000);
`;

const escapedDescendantSource = `
const {spawn} = require('node:child_process');
const escapedCode = \`
  const fs = require('node:fs');
  fs.writeFileSync(process.argv[1], JSON.stringify([Number(process.argv[2]), process.pid]));
  setInterval(() => {}, 1000);
\`;
const escaped = spawn(process.execPath, ['-e', escapedCode, process.argv[1], String(process.pid)], {
  detached: true, stdio: ['ignore', 'inherit', 'inherit'],
});
escaped.once('spawn', () => process.exit(0));
`;

async function cleanupEscaped(pid: number) {
  try { process.kill(-pid, "SIGKILL"); } catch { /* Already gone. */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ }
  await assertDies(pid);
}

async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error("Runner did not settle independently of escaped pipe holders")); }, milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

test("writes exact UTF-8 answer and stdin; isolated absolute cwd; preserves ID case; fresh attempts; only removes run files", async (t) => {
  const f = await fixture(t);
  const answer = " \tλ\r\nline\rfinal  \n\n";
  const code = "  stdin\r\nλ\t \n\n";
  const siblingDirectory = path.join(f.dataDirectory, "test-runs", "another-question", "existing-attempt");
  await mkdir(siblingDirectory, { recursive: true });
  await writeFile(path.join(siblingDirectory, "answer.txt"), "untouched");
  await writeFile(path.join(f.dataDirectory, "settings.json"), "preserved plugin settings");
  const source = `
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => console.log(JSON.stringify({cwd: process.cwd(), files: fs.readdirSync('.'), answer: fs.readFileSync('answer.txt', 'utf8'), input})));
`;
  const workspaces = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const result = await runTests({ ...f, answer, tests: nodeTests(source, [], code) });
    assert.equal(result.status, "passed");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdoutTruncated, false);
    const actual = JSON.parse(result.stdout);
    assert.equal(actual.answer, answer);
    assert.equal(actual.input, code);
    assert.deepEqual(actual.files, ["answer.txt"]);
    assert.equal(path.isAbsolute(actual.cwd), true);
    const actualQuestionDirectory = path.dirname(actual.cwd);
    const expectedQuestionDirectory = await realpath(path.join(f.dataDirectory, "test-runs", f.questionId));
    assert.equal(path.relative(expectedQuestionDirectory, actualQuestionDirectory), "");
    assert.equal(path.basename(actualQuestionDirectory), f.questionId);
    workspaces.add(actual.cwd);
    await assert.rejects(access(actual.cwd));
  }
  assert.equal(workspaces.size, 2);
  assert.equal(await readFile(path.join(siblingDirectory, "answer.txt"), "utf8"), "untouched");
  assert.equal(await readFile(path.join(f.dataDirectory, "settings.json"), "utf8"), "preserved plugin settings");
  await assertEmptyWorkspace(f.dataDirectory, f.questionId);
});

test("passes argv literally with no shell expansion and runs with a workspace temp dir and the user's home", async (t) => {
  const f = await fixture(t);
  const prevSecret = process.env.LH_DESKTOP_API_SECRET;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.LH_DESKTOP_API_SECRET = "host-secret-must-not-leak";
  process.env.OPENAI_API_KEY = "sk-must-not-leak";
  t.after(() => {
    if (prevSecret === undefined) delete process.env.LH_DESKTOP_API_SECRET; else process.env.LH_DESKTOP_API_SECRET = prevSecret;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenAi;
  });
  const args = ["hello world", "*", "$HOME", "$(echo injected)", "; echo injected", "\"quotes\"", ""];
  const source = `console.log(JSON.stringify({cwd: process.cwd(), args: process.argv.slice(1), path: process.env.PATH ?? process.env.Path, home: process.env.HOME, userprofile: process.env.USERPROFILE, tmp: process.env.TMP, temp: process.env.TEMP, tmpdir: process.env.TMPDIR, secret: process.env.LH_DESKTOP_API_SECRET ?? null, openai: process.env.OPENAI_API_KEY ?? null}))`;
  const result = await runTests({ ...f, tests: nodeTests(source, args) });
  assert.equal(result.status, "passed");
  const actual = JSON.parse(result.stdout);
  assert.deepEqual(actual.args, args);
  assert.equal(actual.path, process.env.PATH ?? process.env.Path);
  assert.equal(actual.home, process.env.HOME);
  assert.equal(actual.userprofile, process.env.USERPROFILE);
  assert.equal(actual.tmp, actual.cwd);
  assert.equal(actual.temp, actual.cwd);
  assert.equal(actual.tmpdir, actual.cwd);
  assert.equal(actual.secret, null);
  assert.equal(actual.openai, null);
});

test("uses normal PATH lookup instead of requiring an absolute program", async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: { program: path.basename(process.execPath), args: ["-e", "process.stdout.write('found')"], code: "" } });
  assert.equal(result.status, "passed");
  assert.equal(result.stdout, "found");
});

test("returns nonzero as failed with both streams, not as an exception", async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: nodeTests("process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 23") });
  assert.deepEqual(result, { status: "failed", exitCode: 23, stdout: "out", stderr: "err", stdoutTruncated: false, stderrTruncated: false });
});

test("classifyExit treats Windows 9009 as a missing program only on win32", () => {
  assert.deepEqual(classifyExit(0, "linux"), { status: "passed" });
  assert.deepEqual(classifyExit(1, "win32"), { status: "failed" });
  assert.deepEqual(classifyExit(9009, "win32"), { status: "error", message: WINDOWS_PROGRAM_NOT_FOUND });
  assert.deepEqual(classifyExit(9009, "linux"), { status: "failed" });
});

test("reports missing executables and synchronous invalid spawn arguments as errors", async (t) => {
  const f = await fixture(t);
  for (const tests of [
    { program: "this-executable-does-not-exist-coding-runner-test", args: [], code: "" },
    { program: "", args: [], code: "" },
    { program: "node", args: 42 as unknown as string[], code: "" },
    { program: "node", args: ["bad\0argument"], code: "" },
  ]) {
    const result = await runTests({ ...f, tests });
    assert.equal(result.status, "error");
    assert.equal(result.exitCode, null);
    assert.match(result.message!, /launch/i);
    await assertEmptyWorkspace(f.dataDirectory, f.questionId);
  }
});

test("rejects shells, explicit paths, and unallowlisted programs before spawn", async (t) => {
  const f = await fixture(t);
  for (const program of ["sh", "bash", "zsh", "cmd", "powershell", "pwsh", process.execPath, "/usr/bin/python3", "./node", "curl", "wget"]) {
    const result = await runTests({ ...f, tests: { program, args: ["-"], code: "" } });
    assert.equal(result.status, "error", program);
    assert.equal(result.exitCode, null);
    assert.match(result.message!, /blocked|allowlist|plain executable/i, program);
    await assertEmptyWorkspace(f.dataDirectory, f.questionId);
  }
  for (const program of ["deno", "bun", "go", "cargo", "dotnet"]) {
    const result = await runTests({ ...f, tests: { program, args: ["-"], code: "" } });
    assert.equal(result.status, "error", program);
    assert.equal(result.exitCode, null);
    assert.match(result.message!, /allowlist/, program);
    await assertEmptyWorkspace(f.dataDirectory, f.questionId);
  }
  const prevExtra = process.env.LH_CODING_ALLOWED_PROGRAMS;
  process.env.LH_CODING_ALLOWED_PROGRAMS = "bash,./evil,my-missing-compiler";
  t.after(() => {
    if (prevExtra === undefined) delete process.env.LH_CODING_ALLOWED_PROGRAMS; else process.env.LH_CODING_ALLOWED_PROGRAMS = prevExtra;
  });
  for (const blocked of ["bash", "./evil"]) {
    const result = await runTests({ ...f, tests: { program: blocked, args: [], code: "" } });
    assert.equal(result.status, "error", blocked);
    assert.match(result.message!, /blocked|plain executable/i, blocked);
  }
  const extraAllowed = await runTests({ ...f, tests: { program: "my-missing-compiler", args: [], code: "" } });
  assert.equal(extraAllowed.status, "error");
  assert.doesNotMatch(extraAllowed.message!, /not in the allowlist/);
});

test("an early closed stdin/EPIPE does not crash or replace a valid nonzero exit", async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: nodeTests("require('node:fs').closeSync(0); process.exit(17)", [], "x".repeat(2 * 1024 * 1024)) });
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 17);
});

test("captures only the first 64 KiB of each stream and drains much larger output", async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: nodeTests(`
const {once} = require('node:events');
(async () => {
  process.stdout.write('OUT:'); process.stderr.write('ERR:');
  for (let i = 0; i < 128; i++) {
    if (!process.stdout.write('a'.repeat(65536))) await once(process.stdout, 'drain');
    if (!process.stderr.write('b'.repeat(65536))) await once(process.stderr, 'drain');
  }
})().catch(() => process.exit(3));
`) });
  assert.equal(result.status, "passed");
  assert.equal(result.stdout, "OUT:" + "a".repeat(65532));
  assert.equal(result.stderr, "ERR:" + "b".repeat(65532));
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, true);
});

test("exactly 64 KiB is not marked truncated", async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: nodeTests("process.stdout.write('a'.repeat(65536)); process.stderr.write('b'.repeat(65536));") });
  assert.equal(result.stdout.length, 65536);
  assert.equal(result.stderr.length, 65536);
  assert.equal(result.stdoutTruncated, false);
  assert.equal(result.stderrTruncated, false);
});

test("UTF-8 output caps drop only incomplete truncated suffixes and preserve complete Unicode at the cap", async (t) => {
  const f = await fixture(t);
  for (const character of ["λ", "€", "😀"]) {
    const width = Buffer.byteLength(character);
    for (let retained = 1; retained < width; retained++) {
      const prefixLen = 65536 - retained;
      const prefix = "a".repeat(prefixLen);
      const result = await runTests({ ...f, tests: nodeTests(`const output = "a".repeat(${prefixLen}) + ${JSON.stringify(character + "tail")}; process.stdout.write(output); process.stderr.write(output);`) });
      assert.equal(result.status, "passed");
      for (const stream of [result.stdout, result.stderr]) {
        assert.equal(stream, prefix);
        assert.equal(stream.includes("\ufffd"), false);
        assert.ok(Buffer.byteLength(stream) <= 65536);
      }
      assert.equal(result.stdoutTruncated, true);
      assert.equal(result.stderrTruncated, true);
    }
    const completeLen = 65536 - width;
    const complete = "a".repeat(completeLen) + character;
    for (const suffix of ["", "extra"]) {
      const result = await runTests({ ...f, tests: nodeTests(`const output = "a".repeat(${completeLen}) + ${JSON.stringify(character + suffix)}; process.stdout.write(output); process.stderr.write(output);`) });
      assert.equal(result.stdout, complete);
      assert.equal(result.stderr, complete);
      assert.equal(Buffer.byteLength(result.stdout), 65536);
      assert.equal(Buffer.byteLength(result.stderr), 65536);
      assert.equal(result.stdoutTruncated, suffix !== "");
      assert.equal(result.stderrTruncated, suffix !== "");
    }
  }
});

test("rejects path-escaping question IDs before any filesystem effects", async (t) => {
  const f = await fixture(t);
  for (const questionId of ["", ".", "..", "../escape", "a/b", "a\\b", "/absolute", "a\0b"]) {
    await assert.rejects(runTests({ ...f, questionId, tests: nodeTests("") }), /safe path segment/);
  }
  await assert.rejects(access(f.dataDirectory));
});

test("already aborted signals reject AbortError without any filesystem effects", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort(new Error("custom reason must not disguise cancellation"));
  await assert.rejects(runTests({ ...f, tests: nodeTests(""), signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(access(f.dataDirectory));
});

test("unexpected signal termination is an error observation", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: nodeTests("process.kill(process.pid, 'SIGTERM')") });
  assert.equal(result.status, "error");
  assert.equal(result.exitCode, null);
  assert.match(result.message!, /SIGTERM/);
});

test("kills inherited-pipe descendants when their driver exits", { skip: process.platform === "win32", timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const result = await runTests({ ...f, tests: nodeTests(descendantSource, ["", "exit"]) });
  assert.equal(result.status, "passed");
  await assertTreeDies(JSON.parse(result.stdout));
  await assertEmptyWorkspace(f.dataDirectory, f.questionId);
});

test("abort rejects only after driver/descendant and workspace cleanup; sibling data survives", { timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.root, "pids.json");
  const controller = new AbortController();
  const running = runTests({ ...f, tests: nodeTests(descendantSource, [marker]), signal: controller.signal });
  // Install rejection handling immediately, before requesting cancellation.
  const rejected = assert.rejects(running, { name: "AbortError" });
  const pids: number[] = JSON.parse(await waitForFile(marker));
  controller.abort();
  await rejected;
  await assertTreeDies(pids);
  assert.equal(await readFile(marker, "utf8"), JSON.stringify(pids));
  await assertEmptyWorkspace(f.dataDirectory, f.questionId);
});

test("abort settles and cleans its workspace even after an exited driver leaves an escaped pipe holder", { skip: process.platform === "win32", timeout: 8000 }, async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.root, "escaped-pids.json");
  const controller = new AbortController();
  const running = runTests({ ...f, tests: nodeTests(escapedDescendantSource, [marker]), signal: controller.signal });
  const rejected = assert.rejects(running, { name: "AbortError" });
  const [rootPid, escapedPid]: number[] = JSON.parse(await waitForFile(marker));
  try {
    controller.abort();
    await within(rejected, 2000);
    assertDead(rootPid!);
    await assertEmptyWorkspace(f.dataDirectory, f.questionId);
    // The fixture deliberately escaped the runner's process group. Confirm
    // settlement was not contingent on killing it, then clean it ourselves.
    process.kill(escapedPid!, 0);
  } finally { await cleanupEscaped(escapedPid!); }
});

test("fixed 30 second timeout settles with ordinary and escaped inherited-pipe descendants", { concurrency: true, timeout: 38_000 }, async (t) => {
  await Promise.all([
    t.test("kills the ordinary process tree and cleans only its attempt", async (t) => {
      const f = await fixture(t);
      const marker = path.join(f.root, "pids.json");
      const started = Date.now();
      const result = await runTests({ ...f, tests: nodeTests(descendantSource, [marker]) });
      assert.ok(Date.now() - started >= 29_900);
      assert.equal(result.status, "error");
      assert.match(result.message!, /30 second timeout/);
      await assertTreeDies(JSON.parse(result.stdout));
      assert.equal(await readFile(marker, "utf8"), result.stdout);
      await assertEmptyWorkspace(f.dataDirectory, f.questionId);
    }),
    t.test("settles independently of EOF from an escaped descendant", { skip: process.platform === "win32" }, async (t) => {
      const f = await fixture(t);
      const marker = path.join(f.root, "escaped-pids.json");
      const started = Date.now();
      const running = within(runTests({ ...f, tests: nodeTests(escapedDescendantSource, [marker]) }), 33_000);
      const [rootPid, escapedPid]: number[] = JSON.parse(await waitForFile(marker));
      try {
        const result = await running;
        assert.ok(Date.now() - started >= 29_900);
        assert.equal(result.status, "error");
        assert.equal(result.exitCode, 0); // Driver exit observed before deadline.
        assert.match(result.message!, /30 second timeout/);
        assertDead(rootPid!);
        await assertEmptyWorkspace(f.dataDirectory, f.questionId);
        process.kill(escapedPid!, 0);
      } finally { await cleanupEscaped(escapedPid!); }
    }),
  ]);
});
