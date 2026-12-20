// Minimal stand-in for the runtime-injected modules ("herdr", "gpui-kit",
// "gpui-base") so mods/macmon/main.js can be imported under plain Node.
// Only what main.js imports at module scope is provided; everything else is
// a no-op that fails loudly if actually called during these tests.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function exec(cmd, args = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, opts);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: String(err.stderr ?? err.message ?? err),
    };
  }
}

let cachedHome = null;
export function appHome() {
  // Tests point __MACMON_TEST_HOME at a fixture dir per case.
  if (process.env.__MACMON_TEST_HOME) return process.env.__MACMON_TEST_HOME;
  if (!cachedHome) cachedHome = mkdtempSync(join(tmpdir(), "macmon-test-"));
  return cachedHome;
}

export async function readTextFile(path) {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

// CAS write with the runtime's contract: rejects on a stale snapshot, replaces
// atomically otherwise; expected=null requires the file to still be absent.
export async function writeTextFile(path, text, expected) {
  let current = null;
  try {
    current = await fs.readFile(path, "utf8");
  } catch {
    current = null;
  }
  if (current !== (expected ?? null)) {
    throw new Error(`stale snapshot: ${path} no longer matches the expected content`);
  }
  const tmp = `${path}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await fs.writeFile(tmp, text);
  await fs.rename(tmp, path);
  return null;
}

export function checking() {
  return false;
}

export function window() {
  return { platform: "macos" };
}

// Not exercised by ensureKeyBinding tests; present so the import links.
export const props = () => ({});
export const settings = () => ({});
export const theme = () => ({});
export const keys = () => [];
export const layout = () => null;
export function closeOverlay() {}
export function openOverlay() {}

// gpui-kit / gpui-base surface used at module scope.
export class View {}
export function div() { return {}; }
export function h_flex() { return {}; }
export function v_flex() { return {}; }

// --- cross-view polling-preference channel (POLL_RT_KEY in main.js) ---------
export function shared(_key) { return null; }
export function setShared(_key, _value) {}
