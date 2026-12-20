// Multi-instance poll ownership for macmon views.
//
// Every mounted instance (sidebar widget, details overlay) runs its own tick
// timer. Without coordination, an open details overlay and the sidebar behind
// it each spawn `macmon pipe` every cycle — and the details copy also runs
// ps/top/ioreg for the process table — doubling the monitoring subprocesses
// while the overlay is open. The details instance heartbeats into the shared
// store; other instances treat a fresh heartbeat as "details owns polling" and
// stay quiet. A stale or missing heartbeat means no live details window, so
// the sidebar takes over — self-healing even if close() never ran.
export const DETAIL_BEAT_KEY = "macmon.detail.beat";
// How often the details instance re-stamps its heartbeat (it ticks every second).
// setShared re-renders every mod, so this stays deliberately relaxed — the stale
// threshold below keeps a comfortable margin (≥1.5×) over it.
export const BEAT_REFRESH_MS = 8000;
// A beat older than this means the details window is gone (closed uncleanly,
// crashed, or destroyed without close()); other instances then resume polling.
export const BEAT_STALE_MS = 15000;

/**
 * True when a details-window heartbeat is fresh enough to own polling.
 * @param {unknown} detailBeatAt
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isDetailPollActive(detailBeatAt, nowMs = Date.now()) {
  const t = Number(detailBeatAt);
  // Non-finite or non-positive junk (never written by us) must not wedge the
  // sidebar out of polling forever — treat it as absent.
  if (!Number.isFinite(t) || t <= 0) return false;
  return nowMs - t < BEAT_STALE_MS;
}

/**
 * Whether this instance should run its automatic sampling this tick. The
 * details window always owns sampling while it lives; any other instance
 * samples only when no live details overlay exists. User-initiated actions
 * (the ↗ pop-out's snapshot handoff, interval/pause toggles) are single
 * explicit requests and bypass this.
 * @param {{ isDetail?: boolean, detailBeatAt?: unknown, nowMs?: number }} [state]
 */
export function shouldAutoPoll({ isDetail = false, detailBeatAt = 0, nowMs = Date.now() } = {}) {
  if (isDetail) return true;
  return !isDetailPollActive(detailBeatAt, nowMs);
}