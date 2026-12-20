import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// Every GPU in the machine, one row each, from whichever source can read it:
//
//   NVIDIA — `nvidia-smi --query-gpu=… --format=csv,noheader,nounits`
//            (utilization, VRAM, temperature, power), uBSYS's source,
//            extended to every GPU rather than the first.
//   Tesla K80 pair — the two dies on the legacy 470 stack, which stock
//            nvidia-smi here cannot see; read through the sudo helper
//            omwatch-k80, whose cached CSV has the same shape as above.
//   AMD and other sysfs-exposing cards — /sys/class/drm/card*/device
//            (gpu_busy_percent, mem_info_vram_used/total) plus the card's
//            hwmon (temp1_input, power1_average).
//
// Cards are discovered by walking /sys/class/drm every few sweeps; each tick
// then reads all of their sysfs files with one `cat` whose argv is built
// from the discovered paths (never a shell string). nvidia-smi runs under
// `timeout` so a wedged driver can't stall updates; its 126/127 exit codes
// are what "not installed" looks like, and sampling then skips it until a
// slow retry rather than respawning it every tick.
Item {
  id: root

  property int requests: 0
  property int intervalMs: 2000
  readonly property bool active: requests > 0

  // { gpus: [{vendor, id, name, util, memUsedMb, memTotalMb, tempC, powerW}] }
  property var reading: ({ gpus: [] })
  property bool available: false
  property string reason: ""

  property var history: []

  property var nvidiaGpus: []
  property var sysfsGpus: []
  property var amdCards: []
  property var k80Gpus: []
  property bool k80Down: false
  property int k80RetryIn: 0
  property bool nvidiaMissing: false
  property bool nvidiaBroken: false
  property int nvidiaRetryIn: 0
  property real lastK80At: 0
  property int sweeps: 0
  property real lastPublishAt: 0

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    sweeps = 0
    nvidiaRetryIn = 0
    k80RetryIn = 0
    discoverCards()
    sample()
    prime.restart()
  }

  function deactivate() {
    prime.stop()
    nvidiaGpus = []
    sysfsGpus = []
    k80Gpus = []
    k80Down = false
    k80RetryIn = 0
    history = []
    available = false
    reason = ""
    lastPublishAt = 0
  }

  function forceSample() {
    if (active) sample()
  }

  function sample() {
    sweeps++
    if (sweeps % 10 === 1) discoverCards()
    if (nvidiaRetryIn > 0) nvidiaRetryIn--
    else if (!smiProc.running) {
      smiStarted = false
      smiProc.running = true
    }
    if (k80RetryIn > 0) k80RetryIn--
    else if (!k80Proc.running && Date.now() - lastK80At >= 10000) {
      // K80 stats move slowly; one sudo helper run per 10 s instead of per
      // sweep keeps the auth log quiet and the bar snappy.
      lastK80At = Date.now()
      k80Started = false
      k80Proc.running = true
    }
    if (amdCards.length > 0 && !catProc.running) {
      catPlan = Model.buildAmdCatPlan(amdCards)
      if (catPlan.argv.length > 0) {
        // Fixed argv: the binary, then the discovered sysfs paths in the
        // order the plan maps them back to cards and meanings.
        catProc.command = ["cat"].concat(catPlan.argv)
        catProc.running = true
      }
    }
  }

  function discoverCards() {
    if (!findProc.running) findProc.running = true
  }

  // nvidia-smi runs under `timeout`, so the process always starts and the
  // exit code says what happened: 126/127 — the binary is missing or not
  // executable; anything else nonzero — it started but could not report
  // (usually "no devices"). Both keep whatever the sysfs side still finds.
  property bool smiStarted: false
  property bool k80Started: false
  property var catPlan: ({ argv: [], slots: [] })

  function publish() {
    var gpus = nvidiaGpus.concat(k80Gpus).concat(sysfsGpus)
    reading = { gpus: gpus }
    if (gpus.length > 0) {
      available = true
      reason = ""
    } else if (nvidiaMissing && amdCards.length === 0) {
      // Nothing to read from at all: no nvidia-smi, no sysfs GPU files.
      available = false
      reason = "noGpuSources"
    } else {
      // Something was there but could not report (driver asleep, probe
      // failed, sysfs files unreadable).
      available = false
      reason = "gpuProbeFailed"
    }

    // Both sources land within one sweep; publish history once per sweep
    // rather than once per source.
    var now = Date.now()
    if (!available) return
    if (lastPublishAt > 0 && now - lastPublishAt < intervalMs / 3) return
    lastPublishAt = now
    var value = Model.primaryValue("gpu", reading)
    if (value === null) return
    var next = history.slice(0)
    next.push(value)
    if (next.length > Model.HISTORY) next = next.slice(next.length - Model.HISTORY)
    history = next
  }

  Timer {
    id: prime
    interval: 300
    onTriggered: root.forceSample()
  }

  Timer {
    id: tick
    interval: root.intervalMs
    running: root.active
    repeat: true
    onTriggered: root.forceSample()
  }

  Process {
    id: smiProc
    command: ["timeout", "5", "nvidia-smi",
      "--query-gpu", "index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
      "--format=csv,noheader,nounits"]
    onStarted: root.smiStarted = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (!root.smiStarted) return
        var gpus = Model.parseNvidiaSmi(text)
        if (gpus.length > 0) {
          root.nvidiaMissing = false
          root.nvidiaBroken = false
          root.nvidiaGpus = gpus
        } else {
          root.nvidiaGpus = []
        }
        root.publish()
      }
    }
    onExited: function(exitCode, exitStatus) {
      if (exitCode === 126 || exitCode === 127) {
        // timeout could not run nvidia-smi: not installed (or not
        // executable). Retry eventually, in case it appears.
        root.nvidiaMissing = true
        root.nvidiaGpus = []
        root.nvidiaRetryIn = 300 // sweeps, not seconds: ~10 min at 2s
        root.publish()
      } else if (exitCode !== 0 && root.smiStarted) {
        root.nvidiaBroken = true
        root.nvidiaGpus = []
        root.nvidiaRetryIn = 30
        root.publish()
      }
    }
  }

  // The K80 pair's CSV arrives through omwatch-k80, which already did the
  // root and caching work, so this process only reads the helper's output.
  // There is no "not installed" branch: the helper's presence is a deploy
  // fact, and a down stack (reboot into a state where 470 cannot start,
  // launcher gone, timeout) just retries quietly on the slow clock.
  Process {
    id: k80Proc
    command: ["timeout", "6", "sudo", "-n", "/home/user/.local/bin/omwatch-k80"]
    onStarted: root.k80Started = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (!root.k80Started) return
        var gpus = Model.parseNvidiaSmi(text)
        if (gpus.length > 0) {
          for (var i = 0; i < gpus.length; i++) gpus[i].vendor = "k80 · 470"
          root.k80Down = false
          root.k80RetryIn = 0
          root.k80Gpus = gpus
        } else {
          root.k80Gpus = []
        }
        root.publish()
      }
    }
    onExited: function(exitCode, exitStatus) {
      if (exitCode !== 0 && root.k80Started) {
        root.k80Down = true
        root.k80Gpus = []
        root.k80RetryIn = 30 // sweeps, not seconds: ~1 min at 2s
        root.publish()
      }
    }
  }

  Process {
    id: findProc
    command: ["find", "-L", "/sys/class/drm", "-maxdepth", "5", "(",
      "-name", "gpu_busy_percent", "-o", "-name", "mem_info_vram_used", "-o",
      "-name", "mem_info_vram_total", "-o", "-name", "temp1_input", "-o",
      "-name", "power1_average", "-o", "-name", "power1_input", "-o",
      "-name", "vendor", "-o", "-name", "device", ")"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        root.amdCards = Model.parseAmdCardPaths(text)
        if (root.amdCards.length === 0) {
          // The last sysfs GPU is gone; drop its rows rather than leave
          // stale ones on screen.
          root.sysfsGpus = []
        } else if (root.active && !catProc.running) {
          // Cards changed: read the new set right away so a freshly attached
          // GPU doesn't wait for the next tick.
          root.catPlan = Model.buildAmdCatPlan(root.amdCards)
          if (root.catPlan.argv.length > 0) {
            catProc.command = ["cat"].concat(root.catPlan.argv)
            catProc.running = true
          }
        }
        root.publish()
      }
    }
  }

  Process {
    id: catProc
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var gpus = Model.parseAmdReads(root.catPlan, text)
        if (gpus !== null) {
          root.sysfsGpus = gpus
          root.publish()
        }
        // A null return means sysfs changed under us (a file appeared or
        // vanished mid-read); the next discovery sweep rebuilds the plan.
      }
    }
  }
}
