# herdr-macmon

Apple Silicon system monitor sidebar mod for [Herdr](https://herdr.dev), powered by [`macmon`](https://github.com/vladkens/macmon) (MIT License).

Displays live **CPU, GPU, RAM** (with mini sparklines and progress bars), **SoC / System power (W)**, and **CPU / GPU temperatures** at the bottom of the Herdr sidebar regardless of which Space is active, plus a floating detail window (`↗`) with Disk/Net I/O, Display power, Fans, and Battery info.

![Macmon intro card](preview.png)

*The image above is the intro card — headline, feature pills and a sample-data mock — and the preview the Herdr gallery shows. The figures in the preview are sample data, not real usage.*

## Prerequisites

- Apple Silicon Mac (macOS)
- [`macmon`](https://github.com/vladkens/macmon) installed locally:

```sh
brew install macmon
```

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install `https://github.com/JeongSoonMin/herdr-macmon` using its `RECIPE.md`.

## Manual Installation

1. Copy `mods/macmon/` into `~/.config/herdr-app/mods/macmon/`.
2. Check which layout is currently active (`herdr-app status`). If you already use a personal layout (e.g., one with other installed mods), keep using it and edit it directly in Step 3. Only if you are on a shipped read-only layout (`main`, `terminals`, `win98`), clone it once first (Herdr overwrites shipped layouts on start):
   ```sh
   herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
   ```
3. In your active personal layout file (`~/.config/herdr-app/layouts/<your-layout>.json`), append the `macmon` block inside `sidebar-lists` (`children`) right after `agents`:
   ```json
   {
     "id": "macmon",
     "type": "block",
     "content": {
       "mod": "macmon"
     },
     "size": {
       "px": 196
     },
     "min": 84,
     "max": 360
   }
   ```
4. *(Optional)* Merge `keys.json` into `~/.config/herdr-app/keys.json` to bind `Cmd+Shift+M` to toggle the panel:
   ```json
   "cmd-shift-m": "layout.toggle:macmon"
   ```
   The mod registers this shortcut automatically on first launch when `Cmd+Shift+M` is free, and never overwrites an existing binding — so you can skip this step if you prefer to bind the key yourself. Note: if an older guide already bound `Cmd+Shift+M` to `mod.open:macmon` (the detail window), the auto-registration skips and the sidebar toggle keeps no shortcut — check the chord first, and rebind it to `layout.toggle:macmon` only if that's what you want.
5. Verify:
   ```sh
   herdr-app check ~/.config/herdr-app/mods/macmon
   ```

## Features

- **Space-independent sidebar widget** (`Spaces` → `Agents` → `Macmon`) with resizable top divider and responsive width tracking (`on_size_change`)
- **Toggle shortcut (`Cmd+Shift+M`, auto-registered on first launch when the chord is free)** & automatic polling pause when hidden or window invisible
- **Saved polling preferences** (`2s` → `5s` → `⏸`; broadcast through the shared store so details-window changes apply to the sidebar immediately, with a `localStorage` backup)
- **One sampler at a time:** while the detail window is open it owns the `macmon pipe` (+ ps/top/ioreg) sampling and the sidebar yields — a shared heartbeat elects the single poller, so opening the detail window doesn't double the monitoring subprocesses. Close it and the sidebar resumes within a tick.
- **Detail floating window (`↗`)** with instant snapshot/sparkline handoff, CPU E/P tiers, GPU, Swap/Memory pressure, Display power, Disk R/W, Net In/Out, Fans, Battery, and a live **Top Processes** table (`CPU` / `MEM` sort)
- **Click-to-copy install prompt** when `macmon` is not installed

## Credits & License

- Metrics are read from [`vladkens/macmon`](https://github.com/vladkens/macmon) (MIT License) via `macmon pipe`.
- Licensed under the [MIT License](LICENSE).
