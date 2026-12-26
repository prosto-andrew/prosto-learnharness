import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
test("build refuses symlinked dist and any misplaced dist/data without deleting persistent sentinels", async (t) => {
  // The copied build script resolves dependencies from the plugin's node_modules.
  const temporary = fs.mkdtempSync(path.join(root, ".build-test-"));
  try {
    fs.mkdirSync(path.join(temporary, "scripts"));
    fs.copyFileSync(path.join(root, "scripts/build.mjs"), path.join(temporary, "scripts/build.mjs"));
    const target = path.join(temporary, "preserved"); fs.mkdirSync(target); fs.writeFileSync(path.join(target, "record"), "keep");
    const dist = path.join(temporary, "dist");
    const run = () => spawnSync(process.execPath, [path.join(temporary, "scripts/build.mjs")], { encoding: "utf8" });
    const linkDirectory = (link: string) => {
      try { fs.symlinkSync(target, link, "dir"); return true; }
      catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        return false;
      }
    };
    await t.test("symlinked dist", (linked) => {
      if (!linkDirectory(dist)) return linked.skip("Creating directory symlinks requires extra privileges on this Windows host");
      try {
        const result = run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /symlinked dist/);
        assert.equal(fs.readFileSync(path.join(target, "record"), "utf8"), "keep");
      } finally { fs.unlinkSync(dist); }
    });
    fs.mkdirSync(dist);
    for (const kind of ["file", "directory", "symlink"] as const) {
      await t.test(`dist/data is a ${kind}`, (entry) => {
        const misplaced = path.join(dist, "data");
        if (kind === "file") fs.writeFileSync(misplaced, "keep");
        else if (kind === "directory") { fs.mkdirSync(misplaced); fs.writeFileSync(path.join(misplaced, "record"), "keep"); }
        else if (!linkDirectory(misplaced)) return entry.skip("Creating directory symlinks requires extra privileges on this Windows host");
        const result = run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /misplaced dist\/data/);
        assert.ok(fs.lstatSync(misplaced)); assert.equal(fs.readFileSync(path.join(target, "record"), "utf8"), "keep");
        fs.rmSync(misplaced, { recursive: true });
      });
    }
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
