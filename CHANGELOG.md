# Changelog

## Unreleased

- Zero-RPM stall recovery in `tools/omwatch-fancurve`: once an engaged hwmon
  channel has been observed spinning, three consecutive 0 RPM reads while
  commanding above 0% trigger an `auto` -> `set` recovery cycle (rate-limited
  to once every 30 s). Fans without a tachometer never false-trigger.
- The case-hub max now includes Tesla K80 die 0: a `maxOf` may carry a
  non-sensors source (`{"source": "omwatch-k80", "die": 0}`), resolved from
  the caller's sampled K80 reading and skipped when the die is unreadable
  (e.g. after a bus fall-off). Previously the hub followed only CPU, NVMe
  and RX 580, so a K80-only load left the case fans at their low stage
  while the Nidec blower ran to 100% — the card then fell off the bus.
  `sensor_uses_k80` keeps the K80 sampler on whenever an enabled channel
  reads the die (top-level or nested in a `maxOf`).
- Staged quiet fan curves: `tools/omwatch-fancurve` (Master Control installs it
  to `~/.local/bin/omwatch-fancurve`, with `tools/omwatch-fancurve.service` to
  `/etc/systemd/system/`) holds every controllable channel on a quiet-first
  staged curve with a 3 C hysteresis — the four it8686 channels and the RX 580
  through `omwatch-fanctl`, the RTX 3090 through `omwatch-rtx-fans` under its
  supervised lease (lease renewed before expiry, heartbeat touched every poll).
  `~/.config/omwatch/fan-curves.json` seeds itself with the default wiring on
  first run; the Samsung 970 EVO contributes to the case-hub max at a -15 C
  offset (Phoenix runs ~25 C hotter than its NAND), and the K80 Nidec channel
  ships `"enabled": false` behind its unverified tach/PWM quirk. SIGTERM — and
  any exit path — restores every channel the daemon engaged to driver Auto.
- The fan tab gains a "Staged quiet curves" ON/OFF row at the top, wired to
  the helper's `status`/`enable`/`disable` (argv arrays under `timeout`; the
  helper escalates itself). It polls only while the panel is open and the Fan
  Control tab is showing.
- `omwatch-fanctl auto` on an it8686* channel already at enable=2 with no
  saved state is now a clean no-op (exit 0, standard readback) instead of a
  refusal — the fancurve shutdown pass hits exactly that state on channels it
  never touched. enable != 2 with no state still refuses, fail-closed.

- Split temperatures and fan controls by device. Show both K80 dies from the existing cache, isolate source failures and retain conflicting drive readings with the higher temperature selected.
- Add RTX 3090 per-channel RPM, linked and independent control, temperature curve and supervised return to NVIDIA Auto.

- Check Areca drive temperatures against SMART attribute 194 and identify disks by enclosure and slot. Read SATA SSDs without waking standby drives.

- Restore the original IT8686 fan output before switching back to Auto, including after repeated adjustments and full speed. Leave other controllers on their native Auto paths.

- The GPU widget also shows the two Tesla K80 dies, which report only through
  the legacy 470 userspace and are invisible to `nvidia-smi` and
  `/sys/class/drm`. A new root helper `tools/omwatch-k80` (Master Control
  installs it to `~/.local/bin/omwatch-k80`) self-escalates, runs the
  namespace launcher's nvidia-smi query under `timeout`, and caches the CSV
  in `/run/user/1000` for 5 s so sampler ticks cost at most one launch;
  any failure prints nothing, clears the cache, and exits 1.
- `GpuSampler` reads that helper on its own clock (`timeout 6` + `sudo -n`),
  parses the rows with the existing `parseNvidiaSmi`, tags them
  vendor "k80 · 470", and merges them between the nvidia and sysfs sources.
  A failing helper retries every 30 sweeps and must not hide the 3090.
- The GPU panel adds a dimmed "K80 pair: 470 stack down" row whenever the
  helper reports failure, so a down stack is explained rather than silently
  missing.

## 0.2.0 — 2026-12-12

Full temperature and fan coverage, with fan control.

- Temperatures merge three sources into one reading: `sensors -j` chips,
  NVIDIA GPUs (`nvidia-smi` name/temperature/fan-speed, every tick), and the
  Areca ARC-1882 RAID controller (`arcctl` "hw info" over `sudo -n`, every
  10 sweeps). Groups order cpu → gpu → raid → nvme → disk → other, chips get
  friendly display names where the raw id reads like an address, and the
  headline temperature is the hottest reading across all of them.
- Fans appear under their chip: RPM, pwm duty as a percent (0-255 →
  0-100%), and the driver mode read back from `pwmN_enable`. A fan is
  controllable when its chip pairs `pwmN` with `pwmN_enable`.
- Fan control for controllable fans through the root helper
  `~/.local/bin/omwatch-fanctl` (argv arrays under `timeout`, never shell
  strings): a 0-100% duty slider that applies on release with a hard 20%
  floor (never below 51 raw), an Auto button returning control to the
  driver, live RPM/pwm readback, and one forced fresh sample after each
  write so the mode and duty come from the sensors, not from the plugin.
  Missing helper or a failed run shows "Fan control unavailable".
- A failing source keeps its last good group for three consecutive
  failures, then drops from the merge; `sensors` otherwise keeps its
  existing available/reason/retry behavior.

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
