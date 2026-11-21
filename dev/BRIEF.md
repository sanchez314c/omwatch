# Task: build `omwatch`, an Omarchy shell plugin (QML/Quickshell) — port of uBAPPS system-vitals tray apps

## Goal
One plugin, id `heathen.omwatch`, kind `bar-widget`, `allowMultiple: true`. Each bar instance shows ONE metric chosen by its per-instance `settings.metric`:
`cpu` | `memory` | `gpu` | `disk` | `net` | `temp`. Compact bar label (icon/glyph + value, e.g. `CPU 23%`, `↓1.2M ↑80K`, `52°C`) with a sparkline-free minimal look matching built-in widgets. Clicking opens a dropdown panel with detail: per-core CPU bars; RAM/swap used/total; GPU util/VRAM/temp/power for EVERY GPU (NVIDIA via `nvidia-smi --query-gpu=... --format=csv,noheader,nounits`, AMD via `/sys/class/drm/card*/device/gpu_busy_percent`, `mem_info_vram_used/total`, hwmon); per-device disk read/write rates; per-interface net rates; temps grouped by chip (from `sensors -j`). Panels include a small history graph (last ~60 samples) of the primary value.

## Source to port (read these first, fully)
`../../system-tools/uBAPPS/` — uBCPU, uBDISK, uBNET, uBSYS, uBTEMP (`*.py`, READMEs). Port their data logic and thresholds/colours ideas; ignore GTK/AppIndicator code. Do NOT port uBTIME, uBWEAT, uBRES.

## Omarchy plugin API (read, never modify, /usr/share/omarchy/)
- `~/.claude/skills/omarchy/plugins.md` — rules: PlainText text, Style.duration motion, i18n catalogs, untrusted-data rules. FOLLOW ALL.
- `/usr/share/omarchy/shell/plugins/README.md`, `/usr/share/omarchy/shell/plugins/bar/README.md` (widget contract: injected `bar`, `moduleName`, `settings`).
- Reference implementations to mirror for structure/style: `/usr/share/omarchy/shell/plugins/panels/weather/` (BarWidget + Panel + Model.js), `/usr/share/omarchy/shell/indicators` & `omarchy.indicators` multi-instance pattern, `~/.config/omarchy/plugins/yakumy.station/` (third-party plugin layout).
- Manifest schema: match existing manifests exactly (`schemaVersion: 1`, entryPoints, barWidget{displayName, description, category:"System", allowMultiple:true, defaultSection:"right"}).

## Implementation rules
- Data: read `/proc/stat`, `/proc/meminfo`, `/proc/diskstats`, `/proc/net/dev`, sysfs via Quickshell `FileView`/`Process` (see how first-party plugins read files/run commands). Rates computed from deltas. One shared sampler per metric type (don't spawn duplicate processes per instance if avoidable); 2s default interval, configurable via `settings.interval`.
- Commands: fixed argv arrays only, never shell-interpolated strings. Absent tools (no nvidia-smi, no sensors) degrade gracefully: metric shows `—` and panel explains.
- Skip virtual devices: loop, ram, zram, dm-*? (keep dm), lo, docker*/veth*/virbr* (net). Disks: whole devices only (sdX, nvmeXnY), not partitions.
- Theme colours from the shell theme singleton like built-ins; warn/critical thresholds (CPU ≥80/95, temp ≥75/90°C, RAM ≥85/95) use theme warning/error colours.
- i18n: `i18n/en.json` with all strings via `Commons.Translations`.
- Files: `manifest.json`, `BarWidget.qml`, `Panel.qml`, `Model.js` (pure parsing/rate functions), `samplers/*.qml` as needed, `i18n/en.json`, `README.md` (what it is, install `omarchy plugin add <git-url> --enable`, adding multiple instances with metric settings via `~/.config/omarchy/shell.json`, screenshots placeholder section), `CHANGELOG.md` (0.1.0).
- Tests: `test/` with node-runnable tests (`node test/model.test.js`, plain asserts) for every Model.js parser using fixture strings of real /proc formats incl. edge cases; check how yakumy.station/test is done.
- Validate: `omarchy plugin validate .` must pass. Run tests. Do not enable/install the plugin, do not edit ~/.config/omarchy/shell.json, do not restart the shell — the reviewer does that.
- Commit nothing; leave changes in the working tree.
