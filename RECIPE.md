# Macmon

A live health panel for your Apple Silicon Mac in Herdr's sidebar: CPU, GPU, memory, power draw and temperatures at a glance, on every Space. Click through to a floating detail window for longer history, deeper CPU/GPU detail and the processes using the most power.

![Macmon](preview.png)

## What you see

- **Sidebar panel (`196px` tall, `min: 84`, `max: 360`):**
  - **Header (`30px`):** `Macmon` title + live system wattage badge (`7.9W`, or `missing` / `paused` / `n/a`), with a shortcut tooltip when `layout.toggle:macmon` is bound, and two right-aligned controls: polling interval button (`2s` / `5s` / `⏸`) and pop-out button (`↗`).
  - **Metric rows (`CPU`, `GPU`, `RAM`):** Label (`28px`), 16-bar mini vertical sparkline (`2px` bars up to `11px` tall), right-aligned percentage (plus `used/total` GiB for RAM), and a `4px` rounded progress bar sized dynamically to the measured panel width using theme `ansi4`, `ansi5`, and `ansi2` (shifting to `ansi3` at `>= 75%` and `ansi1` at `>= 90%`).
  - **Bottom summary row:** `SoC <W> · Sys <W>` on the left, and `<CPU°> / <GPU°>` average temperatures on the right (warming to `ansi3` at `>= 75°C` and `ansi1` at `>= 90°C`).
- **Collapsed rail (`< 160px` wide):** Centered vertical stack (`C 8%`, `G 6%`, `M 41%`, `7.9W`) with full stats in the hover tooltip; clicking opens the detail window.
- **Floating detail window (`480×640px`):** Displays SoC chip name & memory size in the draggable title bar, 24-sample sparklines, E/P CPU tier frequencies and active ratios, GPU core count and frequency, RAM + swap + memory pressure, 9 summary chips across 3 rows (`SoC Power`, `System Power`, `CPU / GPU Temp`; `CPU / ANE`, `Display`, `Battery`; `Disk R / W`, `Net In / Out`, `Fans`), and a live **Processes** table (top 10 processes combining `ps`, macOS `top` memory footprint (`phys_footprint`), and `ioreg -r -c IOGPU` `accumulatedGPUTime` delta, sorted in JavaScript, defaulting to `MEM` sort, showing `PID`, `PROCESS`, `CPU%`, `GPU%`, estimated `PWR` in Watts from `macmon` `cpu_power`/`gpu_power` shares, and `MEM`, with `CPU` / `GPU` / `PWR` / `MEM` sort toggle buttons).
- **Missing binary state:** Shows `macmon not installed`, a click-to-copy `brew install macmon` pill (which resets its `"Copied"` label automatically after ~1.8s), and a `Retry` button.

## How it behaves

- **Polling, persistence & auto-pause:** Runs `macmon pipe -s 1` (`-i 500` on initial sample, then `-i 1000`) every `2s` (or `5s` when toggled). Broadcasts the polling interval and paused state through a shared-store key from any instance — details-window changes apply to the sidebar within one tick — with `localStorage` (`macmon.intervalMs`, `macmon.paused`) as backup. Automatically stops polling when paused (`⏸`), when the Herdr window is hidden (`window().visible === false`), when the `macmon` or `sidebar` node is hidden in the active layout, or when `macmon` is missing / running on non-macOS. Resumes immediately on becoming visible again.
- **Single poller (pollsync.js):** While a details overlay lives it owns the sampling — it heartbeats `macmon.detail.beat` into the shared store every 8 s (`BEAT_REFRESH_MS`) and other instances yield while the beat is fresher than 15 s (`BEAT_STALE_MS`); `close()` zeroes the beat so the sidebar resumes on its next tick, and a crashed detail window hands ownership back via the stale threshold. The heartbeat is only stamped while the detail instance can actually poll (window visible, unpaused) — a hidden or paused detail that kept stamping would freeze every instance out of sampling. The yielding sidebar keeps rendering its last snapshot; the pop-out's snapshot handoff and the interval/pause toggles bypass the rule (single explicit requests).
- **Responsive sizing:** Uses `on_size_change` divided by `settings().zoom` on both the sidebar/rail container and detail window so progress bars adapt cleanly to any layout width, sidebar resize, or zoom level.
- **Toggling:** Pressing `Cmd+Shift+M` (from `keys.json`) or running `Toggle Macmon sidebar` in the command palette (`Cmd+Shift+P`) toggles the `macmon` block via `layout.toggle:macmon`.
- **Pop-out window with instant handoff:** Clicking `↗` passes the sidebar's current sample, SoC info, sparkline history, and polling preferences (`props.snapshot`) to the `macmon-detail` window so it renders populated metrics immediately on open, and fetches the live process list by combining `ps -Aco pid=,%cpu=,rss=,comm=`, `top -l 1 -stats pid,mem` (`phys_footprint`), and `ioreg -r -c IOGPU -l -w 0` (`accumulatedGPUTime` delta for `GPU%`) plus estimated `PWR` from `macmon` `cpu_power`/`gpu_power` shares, sorting in JS concurrently on each detail refresh (and immediately re-sorting / refreshing when switching `CPU` / `GPU` / `PWR` / `MEM` sort order). Running `Open Macmon detail window` from the palette opens it cleanly at `480×640` as well (`mod.json` `overlay` size) — as a draggable `window`-kind overlay sharing the `macmon-detail` key, so it reopens where you last dropped it.

## Built from

- `mods/macmon/mod.json` (`place: "none"`, `"overlay": { "kind": "window", "key": "macmon-detail", "width": 480, "height": 640 }` — the `window` kind makes overlays opened via `mod.open` (shortcut/palette) draggable and position-remembering like the ↗ button's window; command palette actions `layout.toggle` for `id: "macmon"` and `mod.open` for `name: "macmon"`).
- `mods/macmon/main.js` exporting `class Macmon extends View` using `gpui-kit` (`View`, `div`), `gpui-base` (`h_flex`, `v_flex`), and `herdr` (`appHome`, `checking`, `closeOverlay`, `exec`, `keys`, `layout`, `openOverlay`, `props`, `readTextFile`, `settings`, `theme`, `window`), plus `mods/macmon/keybind.js` (pure planning logic for the one-time shortcut self-registration).
- External CLI dependency: [`vladkens/macmon`](https://github.com/vladkens/macmon) (MIT License), installed separately via `brew install macmon` (resolves `macmon` on `PATH` or falls back to `/opt/homebrew/bin/macmon`).
- Layout placement: check the user's active layout (`herdr-app status` or `shared.json`'s `layout`), and append `{ "id": "macmon", "type": "block", "content": { "mod": "macmon" }, "size": { "px": 196 }, "min": 84, "max": 360 }` to `sidebar-lists.children` right after `agents` in that personal layout. Only if the active layout is a shipped read-only layout (such as `main`), clone it first (`herdr-app do layout.clone '{"name":"main","as":"my-layout"}'`) before editing so other installed mods are not lost.
- `keys.json`: `"global": { "cmd-shift-m": "layout.toggle:macmon" }`. The mod also self-registers this binding on first launch when it is missing (see Watch out), so a plain folder copy gets the shortcut without any manual merge.

## Watch out

- Requires Apple Silicon macOS and the `macmon` CLI (`brew install macmon`). On non-macOS platforms, the panel displays `macmon requires Apple Silicon macOS` and does not spawn processes.
- Never edit shipped layouts like `layouts/main.json` directly (Herdr overwrites shipped layouts on start). When the user already has a personal layout, edit it in place rather than cloning `main` into a new layout (which would switch away from their other mods).
- `checking()` is guarded in `init()` so `herdr-app check` does not spawn `macmon`, write `localStorage`, register shortcuts, or start timers.
- **First-launch shortcut self-registration:** on its first real launch the mod reads `~/.config/herdr-app/keys.json` and — only when `layout.toggle:macmon` is bound nowhere and `cmd-shift-m` is free in every section — adds `"cmd-shift-m": "layout.toggle:macmon"` to `global` with a CAS write (rejected when the file changed since the read, so a concurrent keys.json edit is never clobbered; Herdr applies keys live, no restart). It never overwrites or shadows an existing binding: a taken chord or pre-existing action leaves the file untouched. A one-time `localStorage` flag prevents re-registration, so removing the shortcut on purpose sticks. Corrupt/missing/unreadable key files are left alone and retried on the next launch.
- **Existing `cmd-shift-m` binding:** if `cmd-shift-m` already maps to another action, self-registration skips (correctly) and the sidebar toggle has no shortcut. Merging this package's `keys.json` naively would silently overwrite the user's existing action; check what `cmd-shift-m` does first and confirm before rebinding it to `layout.toggle:macmon`.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/macmon` exits `0`.
- `herdr-app status` reports no errors and `layout.error` / `keys.error` do not exist.
- Switching Spaces keeps the `Macmon` panel visible at the bottom of the sidebar with live CPU, GPU, RAM, wattage, and temperature updates.
- Clicking `↗` opens the detail window pre-populated with sparklines, SoC/Display/Battery power, Disk R/W, Net In/Out, Fans, and the top Processes list with `CPU%`, `GPU%`, estimated `PWR`, `MEM`, and working `CPU` / `GPU` / `PWR` / `MEM` sort toggles.
- Pressing `Cmd+Shift+M` (or running `herdr-app do layout.toggle '{"id":"macmon"}'`) hides and restores the `Macmon` sidebar block cleanly. The binding arrives either from merging the package `keys.json` or automatically on first launch when the chord is free — no manual step required otherwise.
