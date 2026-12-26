import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, mock, test } from "node:test";

// Hardened build: Antigravity needs LH_ENABLE_ANTIGRAVITY=1 AND the saved
// setting. Every launch of the stand-in `agy` below is recorded, on Windows
// too, so "closed" means no process rather than only a refused answer.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-flag-")));
const prior = Object.fromEntries(["PATH", "LH_DATA_DIR", "LH_AUTH_FILE", "LH_ENABLE_ANTIGRAVITY"].map((key) => [key, process.env[key]]));
const bin = path.join(root, "bin"), script = path.join(root, "fixture.cjs");
const binary = path.join(bin, process.platform === "win32" ? "agy.exe" : "agy");
fs.mkdirSync(bin);
fs.writeFileSync(binary, "stand-in, never executed", { mode: 0o700 });
fs.writeFileSync(script, `
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const {id,method} = JSON.parse(line);
 const result = method === 'initialize' ? {protocolVersion:1,agentInfo:{name:'Antigravity ACP Server',version:'1.5.28'},agentCapabilities:{}}
  : {sessionId:'fixture',configOptions:[{id:'model',type:'select',currentValue:'fixture-model',options:[{value:'fixture-model',name:'Fixture model'}]}]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
});`);
process.env.PATH = `${bin}${path.delimiter}${prior.PATH}`;
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
delete process.env.LH_ENABLE_ANTIGRAVITY;

const launches: string[] = [];
const { spawn, execFile } = childProcess;
mock.method(childProcess, "execFile", ((file: string, ...rest: unknown[]) => {
	if (file !== binary) return (execFile as (...args: unknown[]) => ChildProcess)(file, ...rest);
	launches.push((rest[0] as string[]).join(" "));
	(rest.at(-1) as (error: null, stdout: string) => void)(null, "1.5.28\n");
}) as typeof execFile);
mock.method(childProcess, "spawn", ((file: string, args: string[], options: object) => {
	if (file !== binary) return spawn(file, args, options);
	launches.push(args[0]!);
	return spawn(process.execPath, [script], options);
}) as typeof spawn);
syncBuiltinESMExports();

const { settingsStore } = await import("../src/store/settings.ts");
const { antigravityModels, antigravityRuntimeAllowed } = await import("../src/agent/antigravity/catalog.ts");
const { defaultRunAcp } = await import("../src/agent/antigravity/acp-agent.ts");
const { antigravityAvailable, refreshAntigravityCatalog } = await import("../src/server/antigravity-config.ts");
const { modelCatalogHttp, refreshConnectionCatalog, validateChatSettings } = await import("../src/server/model-catalog.ts");
const { GET: status } = await import("../app/api/antigravity/route.ts");
const { GET: models } = await import("../app/api/models/route.ts");
const { GET: settings } = await import("../app/api/settings/route.ts");

after(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	for (const [key, value] of Object.entries(prior)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { launches.length = 0; });

const flag = (value: string | undefined) => {
	if (value === undefined) delete process.env.LH_ENABLE_ANTIGRAVITY;
	else process.env.LH_ENABLE_ANTIGRAVITY = value;
};
const saved = (enabled: boolean) => settingsStore.writeSettings({ version: 1, antigravity: { enabled } });
const check = () => status(new Request("http://localhost:3000/api/antigravity", { headers: { "x-learnharness-antigravity": "1" } }));

/** Every way the app reaches the CLI: Settings check, picker, named model
 * admission, background refresh and the managed run itself. */
async function assertClosed(when: string) {
	launches.length = 0;
	const response = await check();
	assert.equal(response.status, 403, when);
	assert.deepEqual(await response.json(), { error: "Antigravity is disabled." });
	assert.equal(antigravityAvailable(), false, when);
	assert.equal(antigravityRuntimeAllowed(), false, when);
	assert.throws(() => defaultRunAcp(["acp"], { cwd: root, env: process.env }), /Antigravity is not enabled/, when);
	const catalog = await (await models()).json();
	assert.equal(catalog.antigravityDiscoveryNeeded, undefined, when);
	assert.equal(catalog.providers.find((provider: { id: string }) => provider.id === "antigravity").keyPresent, false, when);
	assert.equal(modelCatalogHttp().models.filter((model) => model.provider === "antigravity").length, 0, when);
	assert.equal(validateChatSettings({ model: { provider: "antigravity", id: "fixture-model" } }).ok, false, when);
	await refreshConnectionCatalog("antigravity");
	await refreshAntigravityCatalog({ force: true });
	assert.equal(antigravityModels().length, 0, when);
	assert.deepEqual(launches, [], `${when}: agy must not start`);
}

test("a saved opt-in alone never opens Antigravity: only LH_ENABLE_ANTIGRAVITY=1 does", { timeout: 20_000 }, async () => {
	saved(true);
	for (const value of [undefined, "", "0", "true"]) {
		flag(value);
		await assertClosed(`flag ${value}`);
	}
});

test("the flag alone does not replace the saved opt-in", { timeout: 20_000 }, async () => {
	flag("1");
	saved(false);
	await assertClosed("setting off");
});

test("flag and setting together open Antigravity; dropping the flag revokes an already discovered catalog", { timeout: 30_000 }, async () => {
	flag("1");
	saved(true);
	assert.equal((await (await models()).json()).antigravityDiscoveryNeeded, true);
	const response = await check();
	assert.equal(response.status, 200);
	assert.equal((await response.json()).modelCount, 1);
	assert.deepEqual(launches, ["--version", "acp"]);
	assert.equal(antigravityAvailable(), true);
	assert.equal(antigravityRuntimeAllowed(), true);
	assert.deepEqual(validateChatSettings({ model: { provider: "antigravity", id: "fixture-model" } }), { ok: true });

	flag(undefined);
	await assertClosed("flag dropped after discovery");
});

test("GET /api/settings names the flag only when it is set, whatever is saved", async () => {
	const read = async () => await (await settings()).json() as Record<string, unknown>;
	for (const enabled of [true, false]) {
		saved(enabled);
		for (const value of [undefined, "", "0", "true"]) {
			flag(value);
			assert.equal("antigravityAllowed" in await read(), false, `flag ${value}, setting ${enabled}`);
		}
		flag("1");
		assert.equal((await read()).antigravityAllowed, true);
	}
});

test("the refusal of a saved Antigravity model names the flag, since Settings hides the block without it", async () => {
	const { isProviderKeyRefusal, providerKeyMissing } = await import("../src/core/settings.ts");
	const { error } = providerKeyMissing("antigravity", ["strong"]);
	assert.equal(error, "Antigravity (ACP) is unavailable. This build needs LH_ENABLE_ANTIGRAVITY=1; then enable and set it up in Settings → Providers.");
	assert.equal(isProviderKeyRefusal(error), true, "still recognized as setup advice, not a failure");
});
