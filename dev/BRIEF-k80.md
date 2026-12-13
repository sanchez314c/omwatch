# BRIEF: omwatch GPU widget gains the Tesla K80 pair (470 stack)

Goal: the omwatch GPU metric (bar pill + panel detail) must also show the two
Tesla K80 dies, which live on the legacy 470 driver stack and are invisible to
stock `nvidia-smi` and to `/sys/class/drm`.

Repo (work ONLY here, never in the live plugin dir):
`/home/user/RAID/Development/Codebases/00-GITHUB/omarchy/omwatch`

## Data source

The K80s are read through a namespace launcher that runs the 470 userspace:

    sudo /home/user/Agent-Work/Research/K80-Unlock/tools/k80-470-run.sh nvidia-smi \
      --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw \
      --format=csv,noheader,nounits

That prints the SAME CSV columns the existing GpuSampler `nvidia-smi` query
produces (one line per K80 die, 2 dies). `Model.parseNvidiaSmi` already parses
this shape: reuse it, do not add a parser.

The launcher takes ~0.3-1 s per run and needs root (passwordless sudo for
user). So the sampler must NOT invoke the launcher directly: it runs
a small helper once per tick, and the helper caches.

Helper spec (`tools/omwatch-k80` in this repo; Master Control installs it
root-owned to `/home/user/.local/bin/omwatch-k80`):

- bash, `set -uo pipefail`, self-escalating: `[ "$(id -u)" = 0 ] || exec sudo -n "$0" "$@"`.
- Cache: `/run/user/1000/omwatch-k80.cache`. If the file exists and its mtime
  is less than 5 s old, `cat` it and exit 0. Else refresh: write the launcher
  command's stdout to a temp file in the same dir and `mv` it over the cache
  (atomic), then `cat` it. Temp name: `omwatch-k80.cache.tmp.$$`; `trap 'rm -f "$tmp"' EXIT`.
- The launcher call runs under `timeout 8`.
- On ANY failure (stack down after a reboot, launcher missing, timeout): print
  nothing on stdout, `rm -f` the cache, exit 1.
- Optional test hook: `OMWATCH_K80_LAUNCHER` env var overrides the launcher
  path (default the absolute path above) so the down-path can be tested with
  `/bin/false` without touching the real stack.

## Sampler changes — samplers/GpuSampler.qml

Mirror the existing `smiProc` pattern, do not invent a new one:

- New `Process { id: k80Proc }`:
  `command: ["timeout", "6", "sudo", "-n", "/home/user/.local/bin/omwatch-k80"]`
  with the same `onStarted` guard, `StdioCollector { waitForEnd: true }` whose
  `onStreamFinished` parses via `Model.parseNvidiaSmi(text)`, then sets every
  parsed row's `vendor` to `"k80 · 470"` before assigning `root.k80Gpus`.
- `onExited`: mirror the nvidia branch but simpler — nonzero exit sets
  `root.k80Down = true`, clears `root.k80Gpus`, sets `root.k80RetryIn = 30`
  (sweeps), calls `root.publish()`; on parse success reset
  `k80Down = false` / `k80RetryIn = 0`. There is no "not installed" branch:
  the helper existing is a deploy fact, and a down stack retries quietly.
- New properties: `property var k80Gpus: []`, `property bool k80Down: false`,
  `property int k80RetryIn: 0`; clear them in `deactivate()` alongside the
  others.
- `sample()`: start `k80Proc` when `k80RetryIn === 0` and not running,
  same `smiStarted`-style guard, decrement `k80RetryIn` alongside the nvidia
  one.
- `publish()`: `var gpus = nvidiaGpus.concat(k80Gpus).concat(sysfsGpus)`.
  Availability logic unchanged — a down K80 stack must NOT hide the 3090
  (`available` stays driven by the existing conditions).
- `Model.primaryValue("gpu")` takes the max util across all rows: idle K80
  dies (util 0) do not change the bar pill, and a busy K80 legitimately
  becomes the pill's value. Leave the pill code alone.

## Panel changes — Panel.qml

The GPU detail (around line 909, `id: gpuDetail`) renders one `gpuCard` per
`root.gpuReading.gpus` entry, showing `name`, `vendor`, a util bar, and the
rest of the row. With the vendor flip above the two K80 dies render as their
own rows already. Required additions:

1. If the gpuCard row does not already show temperature and power per card,
   add them to the row's existing layout for ALL cards (the reading carries
   `tempC` and `powerW`); keep styling consistent with the existing rows
   (reuse whatever the 3090 row uses).
2. When `root.gpuSampler.k80Down` is true (check the actual sampler property
   name the panel has access to — see how it reaches `OmwatchSamplers.gpu`
   around line 44), append one dimmed row at the end of the GPU list:
   text "K80 pair: 470 stack down" with no bars. It must disappear when the
   stack comes back.

Read Panel.qml first; fit these into its existing structure. If the panel
cannot reach sampler state (say `k80Down` is on the sampler object it already
holds via `OmwatchSamplers.gpu`), use that object.

## Do NOT

- Do not touch other metrics (cpu, memory, disk, net, temp), BarWidget.qml,
  shell.json, i18n, or the live plugin copy in ~/.config/omarchy/plugins/.
- Do not call the launcher from QML directly.
- Do not change `Model.parseNvidiaSmi`'s contract.
- No em dashes or AI-slop wording in any user-facing string.

## Acceptance

1. `node test/model.test.js` passes (repo root).
2. Live data check (run on the box as user):
   `sudo -n /home/user/.local/bin/omwatch-k80` must print 2 CSV rows
   (after MC installs the helper). Before that, run the repo copy as root:
   `sudo bash tools/omwatch-k80` — same expectation, and a second run within
   5 s must return instantly (cache).
3. Down-path: `sudo -n env OMWATCH_K80_LAUNCHER=/bin/false bash tools/omwatch-k80`
   prints nothing and exits 1.
4. `python3 -m py_compile` n/a (QML): sanity-check with `omarchy plugin
   validate` — Master Control runs that during deploy; you just keep the QML
   structurally sound (matching braces, valid property types).

Report: DONE with a diff summary (files changed, lines added), the exact
commands you ran for tests and their output tail, and any place where the
panel needed an assumption you made (state it).
