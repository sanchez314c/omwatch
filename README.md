# omwatch

System vitals for the [Omarchy](https://omarchy.org) bar: CPU, memory, GPU,
disk, network, and temperatures — one metric per widget, each with a compact
bar label and a click-through detail panel with a history graph.

A port of the uBAPPS system-vitals tray monitors (uBCPU, uBSYS, uBDISK,
uBNET, uBTEMP) to the Omarchy shell (QML/Quickshell): their /proc and sysfs
data logic, device filters, rate math, and threshold ideas, rebuilt as a
native bar plugin instead of a set of AppIndicator tray icons.

## Metrics

Each widget instance shows one metric, chosen by its `metric` setting:

| Setting   | Bar label                    | Panel                                                                 |
|-----------|------------------------------|-----------------------------------------------------------------------|
| `cpu`     | `CPU 23%`                    | Per-core usage bars, load average, usage history                      |
| `memory`  | `RAM 62%`                    | Used / total / available / cached, swap, usage history                |
| `gpu`     | `GPU 17%`                    | Every GPU: utilization, VRAM, temperature, power, utilization history |
| `disk`    | `R12M W3M`                   | Per-device read/write rates (whole disks only), totals, history       |
| `net`     | `↓1.2M ↑80K`                 | Per-interface download/upload rates, totals, history                  |
| `temp`    | `52°C`                       | Temperatures grouped by chip, hottest reading, history                |

Colors follow the shell theme: readings at the warning threshold ease the
theme's error color toward the text color, readings at the critical threshold
take it outright.

Thresholds (ported from the uBAPPS apps, per the port notes):

| Metric      | Warning | Critical |
|-------------|---------|----------|
| CPU         | 80%     | 95%      |
| Memory      | 85%     | 95%      |
| GPU util    | 75%     | 90%      |
| Temperature | 75°C    | 90°C     |

Disk and network rates never escalate — a fast disk is not a warning.

## Data sources

| Metric   | Source                                                                                              |
|----------|-----------------------------------------------------------------------------------------------------|
| cpu      | `/proc/stat` (per-core deltas), `/proc/loadavg`                                                     |
| memory   | `/proc/meminfo` (used = total − available)                                                           |
| gpu      | NVIDIA: `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits` — every GPU, not just the first. AMD and other sysfs-exposing cards: `/sys/class/drm/card*/device` (`gpu_busy_percent`, `mem_info_vram_used/total`) plus the card's hwmon (`temp1_input`, `power1_average`). |
| disk     | `/proc/diskstats` (512-byte sectors, counter deltas)                                                |
| net      | `/proc/net/dev` (counter deltas), bridge members via `/sys/class/net/*/master`                       |
| temp     | `sensors -j` (lm_sensors: chips, temps, fan RPM and pwm duty) + `nvidia-smi --query-gpu=name,temperature.gpu,fan.speed` (NVIDIA cards) + `sudo -n arcctl` `hw info` (Areca RAID controller, every 10 sweeps). Fan control for pwm fans goes through `~/.local/bin/omwatch-fanctl`. |

Device filtering, ported from uBDISK/uBNET:

- **Disks**: whole devices only (`sdX`, `nvmeXnY`, `mmcblkX`, `vdx`, …);
  partitions (`sda1`, `nvme0n1p2`, …) are skipped. `loop*`, `ram*`, and
  `zram*` are skipped; `dm-*` and `md*` aggregates are kept.
- **Networks**: `lo` and the usual virtual prefixes (`docker*`, `veth*`,
  `virbr*`, `br-*`, `vbox*`, `vmnet*`, `tun*`, `tap*`) are skipped;
  interfaces enslaved to a bridge are listed but left out of the totals so
  their traffic is not counted twice through the bridge.

Missing tools degrade gracefully: a metric whose source is absent (no
`nvidia-smi`, no `sensors`) shows `—` in the bar, and its panel explains what
is missing. `nvidia-smi` and `sensors` run under `timeout` so a hung driver or
sensor bus cannot stall updates.

## Shared samplers

One sampler per metric type, shared by every omwatch instance in the shell:
adding a second widget (or a bar on a second monitor) adds no /proc reads and
no processes. A metric is sampled only while at least one widget shows it,
and every instance of a metric shares one history buffer. A metric's sampling
interval is the fastest interval any of its instances asked for.

## Install

From a git checkout of this repository:

```bash
omarchy plugin add <git-url> --enable
```

That clones the plugin into `~/.config/omarchy/plugins/heathen.omwatch/` and
enables it. To try a local checkout instead, symlink or copy this directory
to `~/.config/omarchy/plugins/heathen.omwatch/` and run
`omarchy plugin enable heathen.omwatch`.

### Multiple instances

The widget allows multiple instances (`allowMultiple`), each with its own
settings. Add entries under `bar.layout.<section>` in
`~/.config/omarchy/shell.json` (the file hot-reloads on save):

```json
{
  "version": 1,
  "bar": {
    "layout": {
      "right": [
        { "id": "heathen.omwatch", "metric": "cpu", "interval": 2 },
        { "id": "heathen.omwatch", "metric": "memory" },
        { "id": "heathen.omwatch", "metric": "gpu" },
        { "id": "heathen.omwatch", "metric": "disk" },
        { "id": "heathen.omwatch", "metric": "net" },
        { "id": "heathen.omwatch", "metric": "temp" },
        { "id": "omarchy.tray" }
      ]
    }
  }
}
```

### Settings

| Setting     | Values                                       | Default | Notes |
|-------------|----------------------------------------------|---------|-------|
| `metric`    | `cpu` `memory` `gpu` `disk` `net` `temp`     | `cpu`   | What this instance shows. An unknown value falls back to `cpu`. |
| `interval`  | 1–60                                         | `2`     | Seconds between samples. The shared sampler runs at the fastest interval any instance of the metric asks for. |

### Interaction

- **left** — open the detail panel
- **middle** — resample now
- **right** — launch a system monitor (`btop`)

## Screenshots

*(placeholder — add bar and panel screenshots here)*

## Development

```bash
omarchy plugin validate .   # manifest checks
node test/model.test.js     # parser/rate/format/threshold tests (plain asserts)
```

The tests drive `Model.js` — all parsing, filtering, rate, formatting, and
threshold logic — with fixture strings of real `/proc`, sysfs-find,
`nvidia-smi`, and `sensors -j` output, including the edge cases each source
is known for.

## License

MIT — see [LICENSE](LICENSE).
