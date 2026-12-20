// Tests for macmon's one-time shortcut self-registration:
//   - planKeyRegistration (pure logic in mods/macmon/keybind.js)
//   - ensureKeyBinding (IO wrapper in mods/macmon/main.js, via runtime stubs)
// Run: node --import ./tests/register-hook.mjs --test tests/  (or see package.json script)
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("./runtime-hook.mjs", import.meta.url);

const { planKeyRegistration, MACMON_CHORD, MACMON_TOGGLE_ACTION } = await import(
  "../mods/macmon/keybind.js"
);
const { ensureKeyBinding } = await import("../mods/macmon/main.js");

// --- localStorage stub (bare global in the Herdr runtime) -------------------
function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    _map: map,
  };
}
globalThis.localStorage = makeStorage();

function fixtureDir(initialKeysText) {
  const dir = mkdtempSync(join(tmpdir(), "macmon-keys-"));
  if (initialKeysText !== undefined) {
    return fs.writeFile(join(dir, "keys.json"), initialKeysText).then(() => dir);
  }
  return Promise.resolve(dir);
}

function withHome(dir, fn) {
  process.env.__MACMON_TEST_HOME = dir;
  return fn();
}

// --- pure logic --------------------------------------------------------------

test("plan: empty object registers into a fresh global section", () => {
  const plan = planKeyRegistration({});
  assert.equal(plan.status, "register");
  assert.deepEqual(plan.updatedKeys, { global: { [MACMON_CHORD]: MACMON_TOGGLE_ACTION } });
});

test("plan: preserves existing sections and keys, adds only the new chord", () => {
  const input = {
    global: { "cmd-t": "tab.new", "cmd-w": "tab.close" },
    terminal: { "cmd-c": "terminal.copy" },
    "layout:foo": { "cmd-g": "tabs-graph.graph" },
  };
  const snapshot = JSON.stringify(input);
  const plan = planKeyRegistration(input);
  assert.equal(plan.status, "register");
  assert.equal(JSON.stringify(input), snapshot, "input must not be mutated");
  assert.notEqual(plan.updatedKeys, input, "updatedKeys must be a deep copy");
  assert.equal(plan.updatedKeys.global[MACMON_CHORD], MACMON_TOGGLE_ACTION);
  const { [MACMON_CHORD]: _addedChord, ...restGlobal } = plan.updatedKeys.global;
  assert.deepEqual(restGlobal, input.global);
  assert.deepEqual(plan.updatedKeys.terminal, input.terminal);
  assert.deepEqual(plan.updatedKeys["layout:foo"], input["layout:foo"]);
});

test("plan: action already bound (string form) in any section → already-bound", () => {
  const plan = planKeyRegistration({ "layout:x": { "cmd-g": MACMON_TOGGLE_ACTION } });
  assert.equal(plan.status, "already-bound");
});

test("plan: action already bound (object form) → already-bound", () => {
  const plan = planKeyRegistration({ global: { "cmd-x": { command: MACMON_TOGGLE_ACTION } } });
  assert.equal(plan.status, "already-bound");
});

test("plan: structured {command, args:{id}} binding of the toggle → already-bound", () => {
  // Exact matching must recognise the object form of the same command+argument
  // — a serialized-JSON substring match would miss it and register a duplicate.
  const plan = planKeyRegistration({ global: { "cmd-x": { command: "layout.toggle", args: { id: "macmon" } } } });
  assert.equal(plan.status, "already-bound");
});

test("plan: unrelated structured action mentioning the target → register (no false positive)", () => {
  const plan = planKeyRegistration({ global: { "cmd-x": { command: "send:text", args: { text: "layout.toggle:macmon" } } } });
  assert.equal(plan.status, "register");
});

test("plan: structured binding of a different command/arg → register", () => {
  const plan = planKeyRegistration({ global: { "cmd-x": { command: "layout.toggle", args: { id: "sidebar" } } } });
  assert.equal(plan.status, "register");
  const plan2 = planKeyRegistration({ global: { "cmd-x": { command: "mod.open", args: { name: "macmon" } } } });
  assert.equal(plan2.status, "register");
});

test("plan: chord taken in global with another action → chord-taken", () => {
  const plan = planKeyRegistration({ global: { [MACMON_CHORD]: "app.palette" } });
  assert.equal(plan.status, "chord-taken");
  assert.equal(plan.where, "global");
});

test("plan: chord taken in a non-global section → chord-taken (no shadowing)", () => {
  const plan = planKeyRegistration({ terminal: { [MACMON_CHORD]: "terminal.copy" } });
  assert.equal(plan.status, "chord-taken");
  assert.equal(plan.where, "terminal");
});

test("plan: non-object input → invalid", () => {
  for (const bad of [null, undefined, 42, "str", []]) {
    assert.equal(planKeyRegistration(bad).status, "invalid");
  }
});

// --- IO wrapper end-to-end ---------------------------------------------------

test("ensure: registers cmd-shift-m when free, sets flag, is idempotent", async () => {
  const dir = await fixtureDir(
    JSON.stringify({ global: { "cmd-t": "tab.new" }, terminal: { "cmd-c": "terminal.copy" } }, null, 2),
  );
  await withHome(dir, () => ensureKeyBinding());
  const written = JSON.parse(await fs.readFile(join(dir, "keys.json"), "utf8"));
  assert.equal(written.global[MACMON_CHORD], MACMON_TOGGLE_ACTION);
  assert.equal(written.global["cmd-t"], "tab.new");
  assert.deepEqual(written.terminal, { "cmd-c": "terminal.copy" });
  assert.equal(globalThis.localStorage.getItem("macmon.keysRegistered.v1"), "1");

  // Second run: flag short-circuits; file untouched even if chord later freed.
  const before = await fs.readFile(join(dir, "keys.json"), "utf8");
  globalThis.localStorage.setItem("macmon.keysRegistered.v1", "1");
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), before);
});

test("ensure: leaves file untouched when action already bound; sets flag", async () => {
  const text = JSON.stringify({ "layout:x": { "cmd-g": MACMON_TOGGLE_ACTION } }, null, 2);
  const dir = await fixtureDir(text);
  globalThis.localStorage.setItem("macmon.keysRegistered.v1", null);
  globalThis.localStorage._map.delete("macmon.keysRegistered.v1");
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), text);
  assert.equal(globalThis.localStorage.getItem("macmon.keysRegistered.v1"), "1");
});

test("ensure: leaves file untouched when chord is taken; sets flag", async () => {
  const text = JSON.stringify({ global: { [MACMON_CHORD]: "app.palette" } }, null, 2);
  const dir = await fixtureDir(text);
  globalThis.localStorage._map.delete("macmon.keysRegistered.v1");
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), text);
  assert.equal(globalThis.localStorage.getItem("macmon.keysRegistered.v1"), "1");
});

test("ensure: corrupt keys.json is left byte-identical and retried next launch", async () => {
  const dir = await fixtureDir("{ not json at all");
  globalThis.localStorage._map.delete("macmon.keysRegistered.v1");
  await withHome(dir, () => ensureKeyBinding());
  assert.equal(await fs.readFile(join(dir, "keys.json"), "utf8"), "{ not json at all");
  assert.equal(globalThis.localStorage.getItem("macmon.keysRegistered.v1"), null);

  // Repair the file → next launch registers.
  await fs.writeFile(join(dir, "keys.json"), JSON.stringify({ global: {} }, null, 2));
  await withHome(dir, () => ensureKeyBinding());
  const written = JSON.parse(await fs.readFile(join(dir, "keys.json"), "utf8"));
  assert.equal(written.global[MACMON_CHORD], MACMON_TOGGLE_ACTION);
});

test("ensure: missing keys.json is not created; no flag set", async () => {
  const dir = await fixtureDir(undefined); // empty temp dir
  globalThis.localStorage._map.delete("macmon.keysRegistered.v1");
  await withHome(dir, () => ensureKeyBinding());
  const entries = await fs.readdir(dir);
  assert.deepEqual(entries, [], "must not create keys.json or leave temp files");
  assert.equal(globalThis.localStorage.getItem("macmon.keysRegistered.v1"), null);
});

test.after(() => {
  delete process.env.__MACMON_TEST_HOME;
});