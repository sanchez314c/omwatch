# Changelog

## 0.1.0 — 2026-11-20

Initial release.

- One bar widget per metric: `cpu`, `memory`, `gpu`, `disk`, `net`, `temp`
  (`allowMultiple`, per-instance `metric` and `interval` settings).
- Detail panels with per-core CPU bars, RAM/swap meters, per-GPU
  utilization/VRAM/temperature/power, per-device disk rates, per-interface
  network rates, and temperatures grouped by chip.
- A history graph (last 60 samples) of each metric's primary value.
- Data logic ported from uBAPPS (uBCPU, uBSYS, uBDISK, uBNET, uBTEMP):
  /proc delta rates, whole-disk and virtual-interface filters, bridge-member
  dedup for network totals, sensor grouping and range filtering.
- Shared samplers: one process set per metric type, no matter how many
  widgets or bars display it; metrics sample only while shown.
- NVIDIA via `nvidia-smi` (every GPU), AMD via `/sys/class/drm` sysfs and
  hwmon; temperatures via `sensors -j`. Missing tools degrade to `—` with an
  explanation in the panel; probed commands run under `timeout`.
- Theme-driven warning/critical coloring (CPU 80/95, RAM 85/95, GPU 75/90,
  temp 75/90°C), i18n catalog (`i18n/en.json`), and node-runnable parser
  tests.
