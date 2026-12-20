// Parser/logic tests for macmon's process-table and sample plumbing (pure
// functions exported from mods/macmon/main.js; runtime specifiers are stubbed
// by runtime-hook.mjs). Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./runtime-hook.mjs", import.meta.url);

const {
  parseMemToKb, parseTopMem, parseIoregGpuTime, parseAllProcesses, attachProcessPower,
  sortProcesses, parseLastJsonLine, pushHistory, isMissingBinaryError, sanitizePollRuntime,
  formatShortcutHint,
} = await import("../mods/macmon/main.js");

// ------------------------------------------------------------- parseMemToKb

test("parseMemToKb converts top/ps memory units to KB", () => {
  assert.equal(parseMemToKb("66M"), 66 * 1024);
  assert.equal(parseMemToKb("1.5G"), 1572864);
  assert.equal(parseMemToKb("98566"), 96); // bare number = bytes
  assert.equal(parseMemToKb("12K"), 12);
  assert.equal(parseMemToKb("2T"), 2 * 1073741824);
  assert.equal(parseMemToKb("100B"), 0); // rounds below 1 KB
  assert.equal(parseMemToKb("12K+"), 12); // top's compress+ suffix; K means KB
  assert.equal(parseMemToKb("  3.5M  "), 3.5 * 1024);
});

test("parseMemToKb returns 0 for junk", () => {
  for (const bad of [null, undefined, "", "abc", "-5M", "5X", "M", "1..2M"]) {
    assert.equal(parseMemToKb(bad), 0, `expected 0 for ${String(bad)}`);
  }
});

// -------------------------------------------------------------- parseTopMem

test("parseTopMem reads the pid/mem table and skips the preamble", () => {
  const out = [
    "Processes: 456 total, 3 running, 2 stuck, 2 unknown, 449 sleeping",
    "Load Avg: 3.22, 3.10, 3.05  CPU usage: 12.5% user, 8.25% sys, 79.25% idle",
    "PID    MEM",
    "98566  66M",
    "123    0K",
    "456    1.5G",
    "not-a-row",
  ].join("\n");
  const map = parseTopMem(out);
  assert.equal(map.get(98566), 66 * 1024);
  assert.equal(map.get(456), 1572864);
  assert.equal(map.has(123), false); // zero-KB rows are dropped
  assert.equal(map.size, 2);
  assert.equal(parseTopMem("").size, 0);
  assert.equal(parseTopMem(null).size, 0);
});

// -------------------------------------------------------- parseIoregGpuTime

test("parseIoregGpuTime sums accumulatedGPUTime per client pid", () => {
  const out = [
    '+-o IOGPUClient  <class AGXAcceleratorClient>',
    '  | | "IOUserClientCreator" = "pid 4242, Safari", ...',
    '  | | "AppUsage" = { "accumulatedGPUTime" = 123456789 }',
    '+-o IOGPUClient  <class AGXAcceleratorClient>',
    '  | | "IOUserClientCreator" = "pid 99, WindowServer", ...',
    '  | | "AppUsage" = { "accumulatedGPUTime" = 500 }',
  ].join("\n");
  const map = parseIoregGpuTime(out);
  assert.equal(map.get(4242), 123456789);
  assert.equal(map.get(99), 500);
  assert.equal(map.size, 2);
  // Empty / unrelated output yields nothing.
  assert.equal(parseIoregGpuTime("no clients here").size, 0);
  assert.equal(parseIoregGpuTime(null).size, 0);
});

// -------------------------------------------------------- parseAllProcesses

test("parseAllProcesses parses ps columns, drops tools, honors the top map", () => {
  const out = [
    "1     0.0      96 launchd",
    "4242  12.5   67584 Safari",
    "98566 3.2    1024 ps",
    "777   1.0     512 top",
    "888   0.5     256 ioreg",
    "garbage line",
  ].join("\n");
  const list = parseAllProcesses(out);
  assert.deepEqual(list.map((p) => p.pid), [1, 4242]);
  assert.deepEqual(list[1], { pid: 4242, cpu: 12.5, memKb: 67584, name: "Safari" });
  // top's precise MEM wins over ps's RSS when available.
  const merged = parseAllProcesses(out, new Map([[4242, 70000]]));
  assert.equal(merged.find((p) => p.pid === 4242).memKb, 70000);
  assert.deepEqual(parseAllProcesses(""), []);
  assert.deepEqual(parseAllProcesses(null), []);
});

// -------------------------------------------------------- attachProcessPower

test("attachProcessPower splits chip power proportionally, nulls without power data", () => {
  const list = [
    { pid: 1, cpu: 50, gpu: null, memKb: 0 },
    { pid: 2, cpu: 50, gpu: null, memKb: 0 },
  ];
  const noPower = attachProcessPower(list, { cpu_tiers: [] }, { ecpu_cores: 4, pcpu_cores: 4 });
  assert.ok(noPower.every((p) => p.powerW === null));

  const sample = { cpu_power: 10, cpu_tiers: [] };
  const out = attachProcessPower(list, sample, { ecpu_cores: 4, pcpu_cores: 4 });
  // totalProcCpu = 100 = denominator; each 50% process gets half of 10 W.
  assert.ok(Math.abs(out[0].powerW - 5) < 1e-9);
  assert.ok(Math.abs(out[1].powerW - 5) < 1e-9);

  // GPU share: only processes with gpu values split the GPU power.
  const gpuList = [{ pid: 1, cpu: 0, gpu: 100, memKb: 0 }];
  const gpuOut = attachProcessPower(gpuList, { gpu_power: 8, cpu_tiers: [] }, {});
  assert.ok(Math.abs(gpuOut[0].powerW - 8) < 1e-9);
});

// ---------------------------------------------------------- sortProcesses

test("sortProcesses orders by mode, tie-breaks by mem then pid, and limits", () => {
  const list = [
    { pid: 3, cpu: 10, gpu: null, memKb: 100, powerW: null },
    { pid: 1, cpu: 10, gpu: 5, memKb: 300, powerW: 2 },
    { pid: 2, cpu: 40, gpu: null, memKb: 200, powerW: null },
  ];
  assert.deepEqual(sortProcesses(list, "mem", 10).map((p) => p.pid), [1, 2, 3]);
  assert.deepEqual(sortProcesses(list, "cpu", 10).map((p) => p.pid), [2, 1, 3]); // 10-cpu tie → mem 300 first
  assert.deepEqual(sortProcesses(list, "gpu", 10).map((p) => p.pid), [1, 2, 3]); // null gpu sorts last
  assert.deepEqual(sortProcesses(list, "pwr", 10).map((p) => p.pid), [1, 2, 3]);
  assert.equal(sortProcesses(list, "mem", 2).length, 2);
  assert.deepEqual(sortProcesses([], "mem", 5), []);
});

// ------------------------------------------------------- parseLastJsonLine

test("parseLastJsonLine finds the sample under trailing noise", () => {
  assert.deepEqual(parseLastJsonLine('{"a":1}\n{"b":2}\n'), { b: 2 });
  assert.deepEqual(parseLastJsonLine('{"a":1}\n{"partial":'), { a: 1 }); // trailing partial line skipped
  assert.equal(parseLastJsonLine("no json\nhere"), null);
  assert.equal(parseLastJsonLine(""), null);
  assert.equal(parseLastJsonLine(null), null);
});

// ------------------------------------------------------------- pushHistory

test("pushHistory clamps, appends and caps", () => {
  assert.deepEqual(pushHistory([], 50, 4), [50]);
  assert.deepEqual(pushHistory([1, 2], 150, 4), [1, 2, 100]); // clamped to 100
  assert.deepEqual(pushHistory([1, 2], -5, 4), [1, 2, 0]); // clamped to 0
  const full = pushHistory([10, 20, 30, 40], 50, 4);
  assert.deepEqual(full, [20, 30, 40, 50]); // oldest evicted at the cap
});

// ------------------------------------------------------ error classification

test("isMissingBinaryError matches start-failure wordings only", () => {
  assert.ok(isMissingBinaryError(new Error("macmon: cannot start (ENOENT)")));
  assert.ok(isMissingBinaryError(new Error("spawn macmon ENOENT")));
  assert.ok(isMissingBinaryError(new Error("command not found: macmon")));
  assert.ok(isMissingBinaryError(new Error("No such file or directory")));
  assert.equal(isMissingBinaryError(new Error("permission denied")), false);
  assert.equal(isMissingBinaryError(new Error("macmon exited with 3")), false);
});

// -------------------------------------------------------- poll runtime sanitizing

test("sanitizePollRuntime keeps only valid intervals and booleans", () => {
  assert.deepEqual(sanitizePollRuntime([2000, true]), { intervalMs: 2000, paused: true });
  assert.deepEqual(sanitizePollRuntime([5000, false]), { intervalMs: 5000, paused: false });
  assert.deepEqual(sanitizePollRuntime([3000, true]), { paused: true }); // unknown interval dropped
  assert.deepEqual(sanitizePollRuntime([2000, "yes"]), { intervalMs: 2000 }); // non-boolean paused dropped
  assert.deepEqual(sanitizePollRuntime("junk"), {});
  assert.deepEqual(sanitizePollRuntime(null), {});
});

test("formatShortcutHint renders mac modifier strokes", () => {
  assert.equal(formatShortcutHint("cmd-shift-m", true), "⌘⇧M");
  assert.equal(formatShortcutHint("ctrl-alt-1", false), "Ctrl+Alt+1");
  assert.equal(formatShortcutHint("", true), "");
});