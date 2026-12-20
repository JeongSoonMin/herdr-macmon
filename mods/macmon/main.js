import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import * as fs from "fs/promises";
import { appHome, checking, closeOverlay, exec, keys, layout, openOverlay, props, readTextFile, settings, setShared, shared, theme, window, writeTextFile } from "herdr";
import { planKeyRegistration } from "./keybind.js";
import { DETAIL_BEAT_KEY, BEAT_REFRESH_MS, shouldAutoPoll } from "./pollsync.js";

const shortcutBoundFlag = "macmon.keysRegistered.v1";

// Cross-view polling-preference channel: cycleInterval() in ANY instance writes
// [intervalMs, paused] here and every tick adopts from it, so a details-window
// toggle moves the sidebar within one second — and survives restarts. The array
// payload keeps the write primitive-shaped on purpose.
const POLL_RT_KEY = ["macmon", "poll-rt"].join(".");
const POLL_INTERVALS = [2000, 5000];

function safeSharedRead(key) {
  try { return shared(key); } catch { return null; }
}

/** @param {unknown} raw @returns {{intervalMs?: number, paused?: boolean}} */
export function sanitizePollRuntime(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    const iv = Number(raw[0]);
    if (POLL_INTERVALS.includes(iv)) out.intervalMs = iv;
    if (typeof raw[1] === "boolean") out.paused = raw[1];
  }
  return out;
}

const MAX_HISTORY_SIDEBAR = 16;
const MAX_HISTORY_DETAIL = 24;
const SIDEBAR_ID = "sidebar";
const DEFAULT_SIDEBAR_WIDTH = 268;
const EXPANDED_THRESHOLD = 160;
const FALLBACK_BIN = "/opt/homebrew/bin/macmon";

// One-time self-registration of the Cmd+Shift+M toggle shortcut so a plain
// folder-copy install (or an agent that skips the recipe's merge step) still
// gets a working keybinding. keys.json is applied live, so no restart needed.
// Never overwrites an existing binding; bails out silently on any problem and
// retries on the next launch until it succeeds or the chord/action is taken.
// The commit is a CAS (expected = the snapshot read above): a concurrent keys.json
// edit by the user, modman or another mod makes the write reject instead of being
// silently clobbered — the flag stays unset and the next launch retries.

export async function ensureKeyBinding() {
  try {
    let flag = null;
    try { flag = localStorage.getItem(shortcutBoundFlag); } catch {}
    if (flag === "1") return;

    const home = String(appHome() ?? "").replace(/\/+$/, "");
    if (!home) return;
    const keysPath = `${home}/keys.json`;

    let text = null;
    try { text = await readTextFile(keysPath); } catch { return; }
    if (text === null || text === undefined) return; // no keys file yet — retry next launch

    let keysObj;
    try { keysObj = JSON.parse(text); } catch { return; } // corrupt — leave untouched, retry later

    const plan = planKeyRegistration(keysObj);
    if (plan.status !== "register") {
      // already-bound / chord-taken are terminal decisions: record and stop.
      // invalid means an unreadable file — do not set the flag, retry next launch.
      if (plan.status === "already-bound" || plan.status === "chord-taken") {
        try { localStorage.setItem(shortcutBoundFlag, "1"); } catch {}
      }
      return;
    }

    await writeTextFile(keysPath, `${JSON.stringify(plan.updatedKeys, null, 2)}\n`, text);
    try { localStorage.setItem(shortcutBoundFlag, "1"); } catch {}
  } catch {
    // Registration must never break the mod; swallow and retry next launch.
  }
}

const clamp = (min, max, value) => Math.min(max, Math.max(min, value));

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function formatGiB(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "–";
  return `${(bytes / (1024 ** 3)).toFixed(1)}G`;
}

function formatWatts(w) {
  if (typeof w !== "number" || !Number.isFinite(w)) return "–";
  return `${w.toFixed(1)}W`;
}

function formatRate(bytesPerSec) {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "–";
  if (bytesPerSec >= 1024 ** 3) return `${(bytesPerSec / (1024 ** 3)).toFixed(1)}G/s`;
  if (bytesPerSec >= 1024 ** 2) return `${(bytesPerSec / (1024 ** 2)).toFixed(1)}M/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)}K/s`;
  return `${Math.round(bytesPerSec)}B/s`;
}

function formatTemp(c) {
  if (typeof c !== "number" || !Number.isFinite(c)) return "–";
  return `${Math.round(c)}°`;
}

function formatRss(kb) {
  if (typeof kb !== "number" || !Number.isFinite(kb) || kb < 0) return "–";
  if (kb >= 1048576) return `${(kb / 1048576).toFixed(1)}G`;
  if (kb >= 1024) return `${Math.round(kb / 1024)}M`;
  return `${Math.round(kb)}K`;
}

export function parseMemToKb(str) {
  if (!str) return 0;
  const m = /^([\d.]+)\s*([BKMGT])?[+-]?$/i.exec(String(str).trim());
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return 0;
  const unit = (m[2] ?? "B").toUpperCase();
  const mult = { B: 1 / 1024, K: 1, M: 1024, G: 1048576, T: 1073741824 }[unit] ?? 0;
  return Math.round(val * mult);
}

export function parseTopMem(stdout) {
  const map = new Map();
  if (!stdout) return map;
  let inTable = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!inTable) {
      if (/^\s*PID\s+MEM\b/.test(rawLine)) inTable = true;
      continue;
    }
    const m = /^\s*(\d+)\s+([^\s]+)/.exec(rawLine);
    if (!m) continue;
    const pid = Number(m[1]);
    const kb = parseMemToKb(m[2]);
    if (pid > 0 && kb > 0) map.set(pid, kb);
  }
  return map;
}

export function parseIoregGpuTime(stdout) {
  const map = new Map();
  if (!stdout) return map;
  let blockPid = null;
  let blockNs = 0;
  const flush = () => {
    if (blockPid !== null && blockNs > 0) {
      map.set(blockPid, (map.get(blockPid) ?? 0) + blockNs);
    }
    blockPid = null;
    blockNs = 0;
  };
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.includes("+-o ")) {
      flush();
      continue;
    }
    const pidMatch = /"IOUserClientCreator"\s*=\s*"pid\s+(\d+)/.exec(rawLine);
    if (pidMatch) {
      blockPid = Number(pidMatch[1]);
      continue;
    }
    if (rawLine.includes('"AppUsage"')) {
      const re = /"accumulatedGPUTime"\s*=\s*(\d+)/g;
      let m;
      while ((m = re.exec(rawLine)) !== null) {
        blockNs += Number(m[1]);
      }
    }
  }
  flush();
  return map;
}

export function parseAllProcesses(psStdout, topMemMap = null) {
  if (!psStdout) return [];
  const list = [];
  for (const rawLine of psStdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(rawLine);
    if (!m) continue;
    const name = m[4].trim();
    if (!name || name === "ps" || name === "top" || name === "ioreg") continue;
    const pid = Number(m[1]);
    const cpu = Number(m[2]);
    const rssKb = Number(m[3]);
    const memKb = topMemMap?.get(pid) ?? rssKb;
    list.push({ pid, cpu, memKb, name });
  }
  return list;
}

export function attachProcessPower(list, sample, soc) {
  const cpuPower = typeof sample?.cpu_power === "number" && Number.isFinite(sample.cpu_power) ? Math.max(0, sample.cpu_power) : null;
  const gpuPower = typeof sample?.gpu_power === "number" && Number.isFinite(sample.gpu_power) ? Math.max(0, sample.gpu_power) : null;
  if (cpuPower === null && gpuPower === null) {
    return list.map((p) => ({ ...p, powerW: null }));
  }

  let totalProcCpu = 0;
  let totalProcGpu = 0;
  for (const p of list) {
    if (p.cpu > 0) totalProcCpu += p.cpu;
    if (p.gpu !== null && p.gpu > 0) totalProcGpu += p.gpu;
  }

  const tiers = Array.isArray(sample?.cpu_tiers) ? sample.cpu_tiers : [];
  const totalCores = tiers.length
    ? tiers.reduce((sum, t) => sum + (t.cores?.length ?? 0), 0)
    : (soc?.ecpu_cores ?? 0) + (soc?.pcpu_cores ?? 0);
  const chipCpuPctSum = (sample?.cpu_active_ratio ?? sample?.cpu_usage_pct ?? 0) * 100 * Math.max(1, totalCores || 1);
  const chipGpuPct = (sample?.gpu_active_ratio ?? sample?.gpu_usage?.[1] ?? 0) * 100;

  const cpuDenom = Math.max(totalProcCpu, chipCpuPctSum, 1);
  const gpuDenom = Math.max(totalProcGpu, chipGpuPct, 1);

  return list.map((p) => {
    const cW = cpuPower !== null && p.cpu > 0 ? cpuPower * (p.cpu / cpuDenom) : 0;
    const gW = gpuPower !== null && p.gpu !== null && p.gpu > 0 ? gpuPower * (p.gpu / gpuDenom) : 0;
    return { ...p, powerW: cW + gW };
  });
}

export function sortProcesses(list, sortMode = "mem", limit = 10) {
  const sorted = list.slice().sort((a, b) => {
    if (sortMode === "cpu") return (b.cpu - a.cpu) || (b.memKb - a.memKb) || (a.pid - b.pid);
    if (sortMode === "gpu") return ((b.gpu ?? -1) - (a.gpu ?? -1)) || (b.memKb - a.memKb) || (a.pid - b.pid);
    if (sortMode === "pwr") return ((b.powerW ?? -1) - (a.powerW ?? -1)) || (b.memKb - a.memKb) || (a.pid - b.pid);
    return (b.memKb - a.memKb) || (b.cpu - a.cpu) || (a.pid - b.pid);
  });
  return sorted.slice(0, limit);
}

async function collectAllProcesses() {
  const [psRes, topRes, ioregRes] = await Promise.all([
    exec("ps", ["-Aco", "pid=,%cpu=,rss=,comm="], { timeout: 3000 }).catch(() => null),
    exec("top", ["-l", "1", "-stats", "pid,mem"], { timeout: 3000 }).catch(() => null),
    exec("ioreg", ["-r", "-c", "IOGPU", "-l", "-w", "0"], { timeout: 3000 }).catch(() => null),
  ]);
  if (!psRes || psRes.code !== 0) return null;
  const topMemMap = topRes && topRes.code === 0 ? parseTopMem(topRes.stdout) : null;
  const gpuNsMap = ioregRes && ioregRes.code === 0 ? parseIoregGpuTime(ioregRes.stdout) : null;
  return {
    list: parseAllProcesses(psRes.stdout, topMemMap),
    gpuNsMap,
    sampledAt: Date.now(),
  };
}

function procCpuTone(t, cpu) {
  if (cpu >= 80) return t.ansi1 ?? t.blocked ?? t.foreground;
  if (cpu >= 30) return t.ansi3 ?? t.done ?? t.foreground;
  if (cpu >= 5) return t.ansi4 ?? t.foreground;
  return t.muted ?? t.dim;
}

function procGpuTone(t, gpu) {
  if (gpu === null) return t.dim;
  if (gpu >= 70) return t.ansi1 ?? t.blocked ?? t.foreground;
  if (gpu >= 25) return t.ansi3 ?? t.done ?? t.foreground;
  if (gpu >= 3) return t.ansi5 ?? t.foreground;
  return t.muted ?? t.dim;
}

function procPowerTone(t, w) {
  if (w === null) return t.dim;
  if (w >= 10) return t.ansi1 ?? t.blocked ?? t.foreground;
  if (w >= 3) return t.ansi3 ?? t.done ?? t.foreground;
  if (w >= 0.5) return t.foreground;
  return t.muted ?? t.dim;
}

function formatProcPower(w) {
  if (typeof w !== "number" || !Number.isFinite(w)) return "–";
  return `${w.toFixed(1)}W`;
}

function procMemTone(t, memKb) {
  if (memKb >= 4 * 1048576) return t.ansi1 ?? t.blocked ?? t.foreground;
  if (memKb >= 2 * 1048576) return t.ansi3 ?? t.done ?? t.foreground;
  return t.muted ?? t.dim;
}

export function parseLastJsonLine(stdout) {
  if (!stdout) return null;
  const lines = stdout.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Keep scanning upward in case a trailing partial line exists.
    }
  }
  return null;
}

function pctTone(t, pct, baseColor) {
  if (pct >= 90) return t.ansi1 ?? t.blocked ?? baseColor;
  if (pct >= 75) return t.ansi3 ?? t.done ?? baseColor;
  return baseColor;
}

function tempTone(t, tempC) {
  if (typeof tempC !== "number" || !Number.isFinite(tempC)) return t.dim;
  if (tempC >= 90) return t.ansi1 ?? t.blocked ?? t.dim;
  if (tempC >= 75) return t.ansi3 ?? t.done ?? t.dim;
  return t.muted ?? t.dim;
}

export function pushHistory(list, value, limit) {
  const next = list.length >= limit ? list.slice(list.length - limit + 1) : list.slice();
  next.push(clamp(0, 100, value));
  return next;
}

export function isMissingBinaryError(err) {
  const msg = String(err?.message ?? err ?? "");
  return /enoent|no such file|not found|cannot start|command not found|exit 127/i.test(msg);
}

// The runtime's reject wording is not a contract, so the regex above is only a
// fast path: when it misses, probe whether the binary can start at all (a
// started binary exits 0/1 with --version; an unstartable one rejects). The
// answer is cached per binary path — at most one probe per launch.
const binaryProbeCache = new Map();
function probeBinaryMissing(bin) {
  if (!binaryProbeCache.has(bin)) {
    binaryProbeCache.set(bin, exec(bin, ["--version"], { timeout: 5000 })
      .then(() => false)
      .catch(() => true));
  }
  return binaryProbeCache.get(bin);
}

export function formatShortcutHint(raw, mac) {
  if (!raw) return "";
  const stroke = String(raw).trim().split(/\s+/)[0];
  if (!stroke) return "";
  const parts = stroke.split("-");
  const mods = [];
  let key = "";
  const map = mac
    ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", super: "⌘", win: "⌘" }
    : { ctrl: "Ctrl+", alt: "Alt+", shift: "Shift+", cmd: "Cmd+", super: "Super+", win: "Win+" };
  for (let i = 0; i < parts.length; i++) {
    const low = parts[i].toLowerCase();
    if (i < parts.length - 1 && map[low]) {
      mods.push(map[low]);
    } else {
      key = parts[i].toUpperCase();
    }
  }
  return `${mods.join("")}${key}`;
}

export default class Macmon extends View {
  init(_props, cx) {
    this.sample = null;
    this.soc = null;
    this.history = { cpu: [], gpu: [], ram: [] };
    this.busy = false;
    this.paused = false;
    this.sleeping = false;
    this.intervalMs = 2000;
    this.lastFetchAt = 0;
    this.error = null;
    this.missing = false;
    this.unsupported = false;
    this.copiedUntil = 0;
    this.bin = "macmon";
    this.measuredWidth = null;
    this.detailWidth = 480;
    this.allProcesses = [];
    this.processes = [];
    this.procSort = "mem";
    this.procBusy = false;
    this.prevGpuNs = null;
    this.prevGpuAt = 0;
    this.lastGpuPct = null;
    this.lastBeatAt = 0; // pollsync.js heartbeat throttle

    const p = props();
    const isDetail = Boolean(p?.detail || p?.overlay);
    if (isDetail) {
      // Window-kind overlays don't get the dialog Esc behavior, so the details
      // window claims the keyboard to close on Esc (renderDetail tracks it).
      this.handle = cx.focus_handle();
      this.handle.focus();
    }
    if (!checking() && !isDetail) {
      // Shared-store runtime first (details-window changes broadcast there),
      // localStorage fills the gaps as the pre-broadcast backup.
      const rt = sanitizePollRuntime(safeSharedRead(POLL_RT_KEY));
      let iv = rt.intervalMs;
      let pz = rt.paused;
      try {
        if (iv == null) {
          const savedInterval = Number(localStorage.getItem("macmon.intervalMs"));
          if (savedInterval === 2000 || savedInterval === 5000) iv = savedInterval;
        }
        if (pz == null && localStorage.getItem("macmon.paused") === "true") pz = true;
      } catch {}
      if (iv != null) this.intervalMs = iv;
      if (pz != null) this.paused = pz;
    }

    if (p?.snapshot) {
      const snap = p.snapshot;
      if (snap.sample) {
        this.sample = snap.sample;
        this.lastFetchAt = Date.now();
      }
      if (snap.soc) this.soc = snap.soc;
      if (snap.history) {
        this.history = {
          cpu: Array.isArray(snap.history.cpu) ? snap.history.cpu.slice() : [],
          gpu: Array.isArray(snap.history.gpu) ? snap.history.gpu.slice() : [],
          ram: Array.isArray(snap.history.ram) ? snap.history.ram.slice() : [],
        };
      }
      if (snap.intervalMs === 2000 || snap.intervalMs === 5000) this.intervalMs = snap.intervalMs;
      if (typeof snap.paused === "boolean") this.paused = snap.paused;
    }

    if (checking()) return;

    const platform = window()?.platform;
    if (platform && platform !== "macos") {
      this.unsupported = true;
      return;
    }

    // One-time shortcut self-registration (see ensureKeyBinding above).
    // Fire-and-forget: never throws, guarded by a localStorage flag.
    // After the platform gate so non-macOS hosts never register keys.
    ensureKeyBinding();

    // pollsync.js: a fresh details window claims poll ownership right away so
    // the sidebar behind it yields on its next tick instead of doubling every
    // `macmon pipe` + ps/top/ioreg cycle. No-op under `herdr-app check`.
    if (isDetail) this.stampDetailBeat(true);

    if (!this.sample && !this.paused) {
      this.fetchSample(cx, true);
    } else if (isDetail && !this.paused) {
      this.fetchProcesses(cx);
    }
    cx.timer.every(1000, (cx) => this.tick(cx));
  }

  applyProcessSnapshot(snapshot) {
    if (!snapshot) return;
    const { list, gpuNsMap, sampledAt } = snapshot;
    if (gpuNsMap && gpuNsMap.size > 0) {
      if (!this.prevGpuNs) {
        this.prevGpuNs = gpuNsMap;
        this.prevGpuAt = sampledAt;
      } else if (sampledAt - this.prevGpuAt >= 300) {
        const elapsedNs = (sampledAt - this.prevGpuAt) * 1e6;
        const gpuPctMap = new Map();
        for (const [pid, currNs] of gpuNsMap.entries()) {
          if (this.prevGpuNs.has(pid)) {
            const deltaNs = Math.max(0, currNs - this.prevGpuNs.get(pid));
            gpuPctMap.set(pid, clamp(0, 100, (deltaNs / elapsedNs) * 100));
          } else if (currNs <= elapsedNs * 2) {
            gpuPctMap.set(pid, clamp(0, 100, (currNs / elapsedNs) * 100));
          }
        }
        this.prevGpuNs = gpuNsMap;
        this.prevGpuAt = sampledAt;
        this.lastGpuPct = gpuPctMap;
      }
    } else {
      // ioreg failed or reports no GPU clients this round: the previous
      // percentages are stale. Drop them (rows render "–") and reset the delta
      // baseline so the next good round isn't averaged over the whole gap.
      this.lastGpuPct = null;
      this.prevGpuNs = null;
      this.prevGpuAt = null;
    }

    const enriched = list.map((p) => ({
      ...p,
      // Keep null for unknown per-process GPU so the row renders "–"
      // (consumers already treat null as unknown: procGpuTone, power math).
      gpu: this.lastGpuPct ? (this.lastGpuPct.get(p.pid) ?? null) : null,
    }));
    const withPower = attachProcessPower(enriched, this.sample, this.soc);
    this.allProcesses = withPower;
    this.processes = sortProcesses(withPower, this.procSort, 10);
  }

  fetchProcesses(cx) {
    if (this.procBusy) return;
    this.procBusy = true;
    cx.spawn(async (cx) => {
      try {
        const snap = await collectAllProcesses();
        if (snap) this.applyProcessSnapshot(snap);
      } catch {
        // Keep previous process list if process inspection transiently fails.
      } finally {
        this.procBusy = false;
        cx.notify();
      }
    });
  }

  isDetail() {
    const p = props();
    return Boolean(p?.detail || p?.overlay);
  }

  isHiddenInLayout() {
    const root = layout();
    return Boolean(findNode(root, "macmon")?.hidden || findNode(root, SIDEBAR_ID)?.hidden);
  }

  // pollsync.js heartbeat: throttled to BEAT_REFRESH_MS, guarded under
  // `herdr-app check`. A store failure degrades ownership to last-writer-wins
  // (the sidebar keeps polling — duplicate sampling beats no sampling).
  stampDetailBeat(force = false) {
    if (checking()) return;
    const now = Date.now();
    if (!force && now - this.lastBeatAt < BEAT_REFRESH_MS) return;
    this.lastBeatAt = now;
    try {
      setShared(DETAIL_BEAT_KEY, now);
    } catch {
      // Shared store unavailable — see above.
    }
  }

  close() {
    // pollsync.js: hand poll ownership back at once when the details window
    // goes away, so the sidebar resumes on its next tick instead of waiting
    // out the stale-heartbeat timeout. If close() never runs (crash), the
    // timeout covers it anyway.
    if (this.isDetail()) {
      try { setShared(DETAIL_BEAT_KEY, 0); } catch { /* app quitting */ }
    }
  }

  tick(cx) {
    // Adopt interval/paused broadcast by another view BEFORE the early returns —
    // unpausing from the details window must wake the sidebar's poll again.
    if (this.syncPollRuntime()) cx.notify();
    // Single-poller rule (pollsync.js): a live details window owns the
    // sampling; the sidebar keeps rendering its last snapshot instead of
    // spawning a second `macmon pipe` (+ ps/top/ioreg) every cycle. The
    // heartbeat is stamped only while the detail instance can actually poll
    // (window visible, unpaused) — a hidden or paused detail that kept
    // stamping would freeze every instance out of sampling.
    if (this.isDetail()) {
      if (!this.paused) {
        const beatWin = window();
        if (!beatWin || beatWin.visible !== false) this.stampDetailBeat();
      }
    } else if (!shouldAutoPoll({ isDetail: false, detailBeatAt: safeSharedRead(DETAIL_BEAT_KEY) })) {
      return;
    }
    if (this.missing || this.unsupported || this.paused || this.busy) return;
    const win = window();
    if ((win && !win.visible) || (!this.isDetail() && this.isHiddenInLayout())) {
      this.sleeping = true;
      return;
    }
    if (Date.now() - this.lastFetchAt < this.intervalMs) return;
    this.fetchSample(cx, false);
  }

  fetchSample(cx, fastInit) {
    if (this.busy) return;
    this.busy = true;
    const includeProcs = this.isDetail();
    cx.spawn(async (cx) => {
      const needSoc = !this.soc;
      const intervalArg = fastInit ? "500" : "1000";
      const args = ["pipe", "-s", "1", "-i", intervalArg];
      if (needSoc) args.push("--soc-info");

      const procsPromise = includeProcs ? collectAllProcesses().catch(() => null) : null;

      let res;
      try {
        try {
          res = await exec(this.bin, args, { timeout: 6000 });
        } catch (err) {
          if (this.bin === "macmon") {
            res = await exec(FALLBACK_BIN, args, { timeout: 6000 });
            this.bin = FALLBACK_BIN;
          } else {
            throw err;
          }
        }

        if (res.code !== 0) {
          const msg = (res.stderr || res.stdout || `exit ${res.code}`).trim();
          throw new Error(msg || `macmon exited with ${res.code}`);
        }

        const parsed = parseLastJsonLine(res.stdout);
        if (!parsed) throw new Error("No JSON sample from macmon");

        this.sample = parsed;
        if (parsed.soc) this.soc = parsed.soc;
        this.error = null;
        this.missing = false;
        this.lastFetchAt = Date.now();

        if (procsPromise) {
          const procSnap = await procsPromise;
          if (procSnap) this.applyProcessSnapshot(procSnap);
        }

        const cpuPct = clamp(0, 100, (parsed.cpu_active_ratio ?? parsed.cpu_usage_pct ?? 0) * 100);
        const gpuPct = clamp(0, 100, (parsed.gpu_active_ratio ?? parsed.gpu_usage?.[1] ?? 0) * 100);
        const ramUsed = parsed.memory?.ram_usage ?? 0;
        const ramTotal = parsed.memory?.ram_total ?? 1;
        const ramPct = clamp(0, 100, (ramUsed / ramTotal) * 100);

        this.history = {
          cpu: pushHistory(this.history.cpu, cpuPct, MAX_HISTORY_DETAIL),
          gpu: pushHistory(this.history.gpu, gpuPct, MAX_HISTORY_DETAIL),
          ram: pushHistory(this.history.ram, ramPct, MAX_HISTORY_DETAIL),
        };
      } catch (err) {
        let missing = isMissingBinaryError(err);
        if (!missing) missing = await probeBinaryMissing(this.bin);
        if (missing) {
          this.missing = true;
          this.error = "macmon is not installed";
        } else {
          this.missing = false;
          this.error = String(err?.message ?? err ?? "Failed to run macmon");
        }
        this.lastFetchAt = Date.now();
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // Adopt polling preferences written by another view (details window). Ticks
  // run at 1 Hz, so a change lands here within a second of any cycle.
  syncPollRuntime() {
    const rt = sanitizePollRuntime(safeSharedRead(POLL_RT_KEY));
    let changed = false;
    if (rt.intervalMs != null && rt.intervalMs !== this.intervalMs) { this.intervalMs = rt.intervalMs; changed = true; }
    if (rt.paused != null && rt.paused !== this.paused) { this.paused = rt.paused; changed = true; }
    return changed;
  }

  cycleInterval(cx) {
    if (!this.paused && this.intervalMs === 2000) {
      this.intervalMs = 5000;
    } else if (!this.paused && this.intervalMs === 5000) {
      this.paused = true;
    } else {
      this.paused = false;
      this.intervalMs = 2000;
      this.lastFetchAt = 0;
      this.fetchSample(cx, false);
    }
    if (!checking()) {
      // Persist from ANY instance — a details-window toggle used to be dropped —
      // and broadcast so every mounted view adopts it on its next tick.
      try {
        localStorage.setItem("macmon.intervalMs", String(this.intervalMs));
        localStorage.setItem("macmon.paused", String(this.paused));
      } catch {}
      try { setShared(POLL_RT_KEY, [this.intervalMs, this.paused]); } catch { /* store unavailable */ }
    }
    cx.notify();
  }

  intervalLabel() {
    if (this.paused) return "⏸";
    return `${Math.round(this.intervalMs / 1000)}s`;
  }

  openDetail() {
    openOverlay({
      mod: "macmon",
      kind: "window",
      key: "macmon-detail",
      width: 480,
      height: 640,
      props: {
        detail: true,
        snapshot: {
          sample: this.sample,
          soc: this.soc,
          history: {
            cpu: this.history.cpu.slice(),
            gpu: this.history.gpu.slice(),
            ram: this.history.ram.slice(),
          },
          intervalMs: this.intervalMs,
          paused: this.paused,
        },
      },
    });
  }

  metrics() {
    const s = this.sample;
    if (!s) return null;
    const cpuPct = clamp(0, 100, (s.cpu_active_ratio ?? s.cpu_usage_pct ?? 0) * 100);
    const gpuPct = clamp(0, 100, (s.gpu_active_ratio ?? s.gpu_usage?.[1] ?? 0) * 100);
    const ramUsed = s.memory?.ram_usage ?? 0;
    const ramTotal = s.memory?.ram_total ?? 1;
    const ramPct = clamp(0, 100, (ramUsed / ramTotal) * 100);
    const swapUsed = s.memory?.swap_usage ?? 0;
    const swapTotal = s.memory?.swap_total ?? 0;
    const pressurePct = s.memory?.pressure_percent ?? null;
    // null (not 0) when the field is absent, so formatWatts renders "–"
    // instead of a misleading "0.0W".
    const chipW = s.chip_power ?? s.all_power ?? null;
    const sysW = s.sys_power ?? null;
    const cpuTemp = s.temp?.cpu_temp_avg ?? null;
    const gpuTemp = s.temp?.gpu_temp_avg ?? null;
    return { s, cpuPct, gpuPct, ramUsed, ramTotal, ramPct, swapUsed, swapTotal, pressurePct, chipW, sysW, cpuTemp, gpuTemp };
  }

  actionButton(t, id, label, tip, onClick) {
    return h_flex()
      .id(id)
      .h(20)
      .px(6)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_size(11)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .cursor_pointer()
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(label);
  }

  sparkline(t, values, color, count, barW, maxH) {
    const slice = values.slice(-count);
    const padCount = Math.max(0, count - slice.length);
    const bars = [];
    for (let i = 0; i < padCount; i++) {
      bars.push(div().w(barW).h(2).rounded(1).bg(t.hover));
    }
    for (let i = 0; i < slice.length; i++) {
      const pct = slice[i];
      const h = clamp(2, maxH, Math.round((pct / 100) * maxH));
      const isLast = i === slice.length - 1;
      bars.push(
        div()
          .w(barW)
          .h(h)
          .rounded(1)
          .bg(color)
          .when(!isLast, (el) => el.opacity(0.55))
      );
    }
    return h_flex().h(maxH).gap(1).items_end().children(bars);
  }

  metricRow(t, label, pct, rightText, historyValues, baseColor, trackPx, sparkCount) {
    const color = pctTone(t, pct, baseColor);
    const fillPx = pct <= 0 ? 0 : clamp(2, trackPx, Math.round((trackPx * pct) / 100));
    return v_flex()
      .gap(3)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(6)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(div().w(28).text_size(11.5).font_medium().text_color(t.muted).child(label))
              .child(this.sparkline(t, historyValues, color, sparkCount, 2, 11))
          )
          .child(
            div()
              .text_size(11.5)
              .font_medium()
              .text_color(color)
              .child(rightText)
          )
      )
      .child(
        h_flex()
          .w(trackPx)
          .h(4)
          .rounded(2)
          .bg(t.hover)
          .overflow_hidden()
          .when(fillPx > 0, (el) => el.child(div().w(fillPx).h(4).rounded(2).bg(color)))
      );
  }

  renderRail(t, m) {
    const cpuStr = m ? `${Math.round(m.cpuPct)}%` : "–";
    const gpuStr = m ? `${Math.round(m.gpuPct)}%` : "–";
    const ramStr = m ? `${Math.round(m.ramPct)}%` : "–";
    const wattStr = m ? formatWatts(m.sysW) : "–";
    const tip = this.unsupported
      ? "Macmon requires Apple Silicon macOS"
      : this.missing
        ? "macmon not installed — run: brew install macmon"
        : m
          ? `Macmon · CPU ${cpuStr} · GPU ${gpuStr} · RAM ${ramStr} (${formatGiB(m.ramUsed)}/${formatGiB(m.ramTotal)}) · Sys ${wattStr}`
          : (this.error ? `Macmon error: ${this.error}` : "Macmon: starting…");

    return v_flex()
      .id("macmon-root")
      .size_full()
      .py(6)
      .px(4)
      .items_center()
      .justify_center()
      .gap(3)
      .cursor_pointer()
      .tooltip(tip)
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - (this.measuredWidth ?? 0)) >= 2) {
          this.measuredWidth = w;
          cx.notify();
        }
      })
      .on_click(() => this.openDetail())
      .hover((s) => s.bg(t.hover))
      .child(div().text_size(10).font_semibold().text_color(m ? pctTone(t, m.cpuPct, t.ansi4) : t.dim).child(`C ${cpuStr}`))
      .child(div().text_size(10).font_semibold().text_color(m ? pctTone(t, m.gpuPct, t.ansi5) : t.dim).child(`G ${gpuStr}`))
      .child(div().text_size(10).font_semibold().text_color(m ? pctTone(t, m.ramPct, t.ansi2) : t.dim).child(`M ${ramStr}`))
      .child(div().text_size(10).text_color(t.dim).child(wattStr));
  }

  toggleShortcutHint() {
    const binding = keys().find((k) => k.action === "layout.toggle:macmon")?.keys;
    return formatShortcutHint(binding, window()?.platform === "macos");
  }

  renderMissing(t) {
    const copied = Date.now() < this.copiedUntil;
    return v_flex()
      .gap(6)
      .py(4)
      .child(div().text_size(11.5).text_color(t.muted).child("macmon not installed"))
      .child(
        h_flex()
          .id("macmon-install-cmd")
          .px(8)
          .py(5)
          .rounded(6)
          .bg(t.hover)
          .hover((s) => s.bg(t.selected))
          .cursor_pointer()
          .tooltip("Click to copy install command")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.write_to_clipboard("brew install macmon");
            const until = Date.now() + 1800;
            this.copiedUntil = until;
            cx.notify();
            cx.spawn(async (cx) => {
              await cx.sleep(1850);
              if (this.copiedUntil === until) cx.notify();
            });
          })
          .child(
            div()
              .text_size(11)
              .text_color(copied ? (t.ansi2 ?? t.accent ?? t.foreground) : t.foreground)
              .truncate()
              .child(copied ? "Copied: brew install macmon" : "brew install macmon")
          )
      )
      .child(
        h_flex()
          .id("macmon-retry")
          .h(24)
          .px(10)
          .rounded(6)
          .bg(t.hover)
          .hover((s) => s.bg(t.selected))
          .items_center()
          .justify_center()
          .cursor_pointer()
          .text_size(11.5)
          .text_color(t.foreground)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            this.missing = false;
            this.error = null;
            this.bin = "macmon";
            this.lastFetchAt = 0;
            this.fetchSample(cx, true);
          })
          .child("Retry")
      );
  }

  renderSidebar(t, width, m) {
    const trackPx = clamp(100, 420, Math.round(width) - 24);
    const wattBadge = this.unsupported
      ? "n/a"
      : this.missing
        ? "missing"
        : m
          ? formatWatts(m.sysW)
          : (this.paused ? "paused" : "…");
    const shortcutHint = this.toggleShortcutHint();

    const header = h_flex()
      .h(30)
      .flex_none()
      .px(8)
      .mx(8)
      .mt(2)
      .items_center()
      .justify_between()
      .text_size(11.5)
      .font_medium()
      .text_color(t.dim)
      .child(
        h_flex()
          .id("macmon-title")
          .gap(6)
          .items_center()
          .tooltip(shortcutHint ? `Macmon · Toggle with ${shortcutHint}` : "Macmon")
          .child("Macmon")
          .child(div().text_color(t.muted).text_size(11).child(wattBadge))
      )
      .child(
        h_flex()
          .gap(2)
          .items_center()
          .child(
            this.actionButton(
              t,
              "macmon-interval",
              this.intervalLabel(),
              this.paused ? "Resume polling (2s)" : `Polling every ${this.intervalMs / 1000}s (click to change)`,
              (_e, cx) => this.cycleInterval(cx)
            )
          )
          .child(
            this.actionButton(t, "macmon-popout", "↗", "Open Macmon detail window", () => this.openDetail())
          )
      );

    let bodyContent;
    if (this.unsupported) {
      bodyContent = [
        div().py(6).text_size(11.5).text_color(t.dim).child("macmon requires Apple Silicon macOS"),
      ];
    } else if (this.missing) {
      bodyContent = [this.renderMissing(t)];
    } else if (m) {
      const cpuPctText = `${Math.round(m.cpuPct)}%`;
      const gpuPctText = `${Math.round(m.gpuPct)}%`;
      const ramText = `${formatGiB(m.ramUsed)}/${formatGiB(m.ramTotal)} (${Math.round(m.ramPct)}%)`;
      bodyContent = [
        this.metricRow(t, "CPU", m.cpuPct, cpuPctText, this.history.cpu, t.ansi4, trackPx, MAX_HISTORY_SIDEBAR),
        this.metricRow(t, "GPU", m.gpuPct, gpuPctText, this.history.gpu, t.ansi5, trackPx, MAX_HISTORY_SIDEBAR),
        this.metricRow(t, "RAM", m.ramPct, ramText, this.history.ram, t.ansi2, trackPx, MAX_HISTORY_SIDEBAR),
        h_flex()
          .pt(2)
          .items_center()
          .justify_between()
          .text_size(11)
          .child(
            div()
              .text_color(t.dim)
              .truncate()
              .child(`SoC ${formatWatts(m.chipW)} · Sys ${formatWatts(m.sysW)}`)
          )
          .child(
            h_flex()
              .flex_none()
              .gap(4)
              .items_center()
              .child(div().text_color(tempTone(t, m.cpuTemp)).child(formatTemp(m.cpuTemp)))
              .child(div().text_color(t.dim).child("/"))
              .child(div().text_color(tempTone(t, m.gpuTemp)).child(formatTemp(m.gpuTemp)))
          ),
      ];
    } else if (this.error) {
      bodyContent = [
        v_flex()
          .gap(6)
          .py(4)
          .child(div().text_size(11.5).text_color(t.ansi1 ?? t.blocked).child(this.error))
          .child(
            h_flex()
              .id("macmon-retry")
              .h(24)
              .px(10)
              .rounded(6)
              .bg(t.hover)
              .hover((s) => s.bg(t.selected))
              .items_center()
              .justify_center()
              .cursor_pointer()
              .text_size(11.5)
              .text_color(t.foreground)
              .on_click((_e, cx) => {
                this.lastFetchAt = 0;
                this.fetchSample(cx, true);
              })
              .child("Retry")
          ),
      ];
    } else {
      bodyContent = [
        div().py(6).text_size(11.5).text_color(t.dim).child("Starting macmon…"),
      ];
    }

    return v_flex()
      .id("macmon-root")
      .size_full()
      .min_h(0)
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - (this.measuredWidth ?? 0)) >= 2) {
          this.measuredWidth = w;
          cx.notify();
        }
      })
      .child(header)
      .child(
        v_flex()
          .id("macmon-body")
          .flex_1()
          .min_h(0)
          .px(12)
          .pb(8)
          .gap(7)
          .overflow_y_scrollbar()
          .mode("hover")
          .children(bodyContent)
      );
  }

  detailChip(t, label, value, color) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .px(8)
      .py(6)
      .rounded(7)
      .bg(t.surface ?? t.hover)
      .gap(2)
      .child(div().text_size(10.5).text_color(t.dim).child(label))
      .child(div().text_size(12.5).font_semibold().text_color(color ?? t.foreground).truncate().child(value));
  }

  sortButton(t, mode, label) {
    const active = this.procSort === mode;
    return h_flex()
      .id(`macmon-sort-${mode}`)
      .h(18)
      .px(6)
      .items_center()
      .justify_center()
      .rounded(4)
      .text_size(10.5)
      .font_medium()
      .when(active, (el) => el.bg(t.selected))
      .text_color(active ? t.foreground : t.dim)
      .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (this.procSort === mode) return;
        this.procSort = mode;
        if (this.allProcesses.length) {
          this.processes = sortProcesses(this.allProcesses, this.procSort, 10);
        }
        this.fetchProcesses(cx);
        cx.notify();
      })
      .child(label);
  }

  renderProcesses(t) {
    const headerRow = h_flex()
      .px(6)
      .pb(2)
      .gap(6)
      .items_center()
      .text_size(10.5)
      .text_color(t.dim)
      .child(div().w(40).flex_none().child("PID"))
      .child(div().flex_1().min_w(0).child("PROCESS"))
      .child(h_flex().w(44).flex_none().justify_end().child("CPU"))
      .child(h_flex().w(42).flex_none().justify_end().child("GPU"))
      .child(
        h_flex()
          .w(44)
          .flex_none()
          .justify_end()
          .tooltip("Estimated power from CPU% + GPU% share of SoC power")
          .child("PWR")
      )
      .child(h_flex().w(46).flex_none().justify_end().child("MEM"));

    const rows = this.processes.length
      ? this.processes.map((p, idx) => {
          const gpuText = p.gpu === null ? "–" : `${p.gpu.toFixed(1)}%`;
          const pwrText = formatProcPower(p.powerW);
          return h_flex()
            .id(`macmon-proc-${idx}-${p.pid}`)
            .px(6)
            .py(1.5)
            .gap(6)
            .items_center()
            .rounded(5)
            .hover((s) => s.bg(t.hover))
            .text_size(11.5)
            .child(div().w(40).flex_none().text_color(t.dim).child(String(p.pid)))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_color(t.foreground)
                .tooltip(`${p.name} (PID ${p.pid}) · GPU ${gpuText} · Est. ${pwrText}`)
                .child(p.name)
            )
            .child(
              h_flex()
                .w(44)
                .flex_none()
                .justify_end()
                .font_medium()
                .text_color(procCpuTone(t, p.cpu))
                .child(`${p.cpu.toFixed(1)}%`)
            )
            .child(
              h_flex()
                .w(42)
                .flex_none()
                .justify_end()
                .font_medium()
                .text_color(procGpuTone(t, p.gpu))
                .child(gpuText)
            )
            .child(
              h_flex()
                .w(44)
                .flex_none()
                .justify_end()
                .text_color(procPowerTone(t, p.powerW))
                .child(pwrText)
            )
            .child(
              h_flex()
                .w(46)
                .flex_none()
                .justify_end()
                .text_color(procMemTone(t, p.memKb))
                .child(formatRss(p.memKb))
            );
        })
      : [div().px(6).py(4).text_size(11.5).text_color(t.dim).child("Loading processes…")];

    return v_flex()
      .pt(2)
      .gap(4)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Processes"))
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .child(this.sortButton(t, "cpu", "CPU"))
              .child(this.sortButton(t, "gpu", "GPU"))
              .child(this.sortButton(t, "pwr", "PWR"))
              .child(this.sortButton(t, "mem", "MEM"))
          )
      )
      .child(
        v_flex()
          .rounded(7)
          .bg(t.surface ?? t.hover)
          .p(5)
          .gap(1)
          .child(headerRow)
          .children(rows)
      );
  }

  renderDetail(t, m, overlayId) {
    const soc = this.soc ?? m?.s?.soc;
    const chipLabel = soc?.chip_name
      ? `${soc.chip_name}${soc.memory_gb ? ` · ${soc.memory_gb}GB` : ""}`
      : "Macmon";

    const topBar = h_flex()
      .h(36)
      .flex_none()
      .px(12)
      .items_center()
      .justify_between()
      .border_b(1)
      .border_color(t.border)
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(chipLabel))
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .child(
            this.actionButton(
              t,
              "macmon-detail-interval",
              this.intervalLabel(),
              "Cycle polling interval / pause",
              (_e, cx) => this.cycleInterval(cx)
            )
          )
          .when(Boolean(overlayId), (el) =>
            el.child(
              this.actionButton(t, "macmon-detail-close", "×", "Close", () => { try { closeOverlay(overlayId); } catch { /* already closed */ } })
            )
          )
      );

    let body = [];
    if (this.unsupported) {
      body = [div().text_size(12).text_color(t.dim).child("macmon requires Apple Silicon macOS")];
    } else if (this.missing) {
      body = [this.renderMissing(t)];
    } else if (m) {
      const s = m.s;
      const trackPx = clamp(160, 640, this.detailWidth - 28);
      const tiers = s.cpu_tiers ?? [];
      const tierText = tiers.length
        ? tiers
            .map((tier) => {
              const count = tier.cores?.length ?? "";
              const pct = Math.round((tier.active_ratio ?? 0) * 100);
              return `${tier.label}${count} ${pct}% @ ${tier.freq_mhz} MHz`;
            })
            .join("  ·  ")
        : `E ${Math.round((s.ecpu_active_ratio ?? 0) * 100)}% @ ${s.ecpu_freq_mhz ?? "–"} MHz · P ${Math.round((s.pcpu_active_ratio ?? 0) * 100)}% @ ${s.pcpu_freq_mhz ?? "–"} MHz`;

      const gpuFreq = s.gpu_freq_mhz ?? s.gpu_usage?.[0] ?? "–";
      const gpuCores = soc?.gpu_cores ? `${soc.gpu_cores} cores · ` : "";
      const swapLine = m.swapTotal > 0 ? ` · Swap ${formatGiB(m.swapUsed)}/${formatGiB(m.swapTotal)}` : "";
      const pressureLine = m.pressurePct !== null ? ` · Pressure ${m.pressurePct}%` : "";
      const fansText = Array.isArray(s.fans) && s.fans.length
        ? s.fans.map((f) => `${f.rpm} rpm`).join(" / ")
        : "–";
      const batteryText = typeof s.battery_percent === "number"
        ? `${s.battery_percent}%${s.battery_charging ? " ⚡" : s.battery_plugged ? " (AC)" : ""}`
        : "–";
      const diskText = `${formatRate(s.disk_read)} / ${formatRate(s.disk_write)}`;
      const netText = `${formatRate(s.net_in)} / ${formatRate(s.net_out)}`;

      body = [
        this.metricRow(t, "CPU", m.cpuPct, `${Math.round(m.cpuPct)}%`, this.history.cpu, t.ansi4, trackPx, MAX_HISTORY_DETAIL),
        div().text_size(11).text_color(t.dim).child(tierText),
        this.metricRow(t, "GPU", m.gpuPct, `${Math.round(m.gpuPct)}%`, this.history.gpu, t.ansi5, trackPx, MAX_HISTORY_DETAIL),
        div().text_size(11).text_color(t.dim).child(`${gpuCores}${gpuFreq} MHz · ${formatWatts(s.gpu_power)}`),
        this.metricRow(
          t,
          "RAM",
          m.ramPct,
          `${formatGiB(m.ramUsed)} / ${formatGiB(m.ramTotal)} (${Math.round(m.ramPct)}%)`,
          this.history.ram,
          t.ansi2,
          trackPx,
          MAX_HISTORY_DETAIL
        ),
        div().text_size(11).text_color(t.dim).child(`RAM ${formatWatts(s.ram_power)}${swapLine}${pressureLine}`),
        h_flex()
          .gap(8)
          .pt(4)
          .child(this.detailChip(t, "SoC Power", formatWatts(m.chipW), t.foreground))
          .child(this.detailChip(t, "System Power", formatWatts(m.sysW), t.foreground))
          .child(this.detailChip(t, "CPU / GPU Temp", `${formatTemp(m.cpuTemp)} / ${formatTemp(m.gpuTemp)}`, tempTone(t, Math.max(m.cpuTemp ?? 0, m.gpuTemp ?? 0)))),
        h_flex()
          .gap(8)
          .child(this.detailChip(t, "CPU / ANE", `${formatWatts(s.cpu_power)} / ${formatWatts(s.ane_power)}`, t.muted))
          .child(this.detailChip(t, "Display", formatWatts(s.display_power), t.muted))
          .child(this.detailChip(t, "Battery", batteryText, t.muted)),
        h_flex()
          .gap(8)
          .child(this.detailChip(t, "Disk R / W", diskText, t.muted))
          .child(this.detailChip(t, "Net In / Out", netText, t.muted))
          .child(this.detailChip(t, "Fans", fansText, t.muted)),
        this.renderProcesses(t),
      ];
    } else if (this.error) {
      body = [div().text_size(12).text_color(t.ansi1 ?? t.blocked).child(this.error)];
    } else {
      body = [div().text_size(12).text_color(t.dim).child("Starting macmon…")];
    }

    return v_flex()
      .id("macmon-detail-root")
      .size_full()
      .bg(t.popover ?? t.chrome ?? t.surface)
      .when(Boolean(this.handle), (el) => el.track_focus(this.handle))
      .on_key_down((e, cx) => {
        // Esc closes the details window (window-kind overlays get no host-side
        // Esc); the × button and this handler both tolerate an already-closed id.
        if (e.key === "escape" && overlayId) {
          try { closeOverlay(overlayId); } catch { /* already closed */ }
          cx.stop_propagation();
        }
      })
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - this.detailWidth) >= 2) {
          this.detailWidth = w;
          cx.notify();
        }
      })
      .child(topBar)
      .child(
        v_flex()
          .id("macmon-detail-body")
          .flex_1()
          .min_h(0)
          .p(12)
          .gap(5)
          .overflow_y_scrollbar()
          .mode("hover")
          .children(body)
      );
  }

  render() {
    const t = theme();
    const p = props();
    const win = window();
    if (this.sleeping && (!win || win.visible) && (this.isDetail() || !this.isHiddenInLayout())) {
      this.sleeping = false;
      this.lastFetchAt = 0;
    }

    const m = this.metrics();
    if (p?.detail || p?.overlay) {
      return this.renderDetail(t, m, p?.overlay ?? null);
    }

    const sidebarNode = findNode(layout(), SIDEBAR_ID);
    const layoutWidth = sidebarNode?.size?.px;
    const width = this.measuredWidth ?? (typeof layoutWidth === "number" ? layoutWidth : DEFAULT_SIDEBAR_WIDTH);
    if (width < EXPANDED_THRESHOLD) {
      return this.renderRail(t, m);
    }
    return this.renderSidebar(t, width, m);
  }
}
