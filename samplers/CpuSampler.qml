import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// CPU usage from /proc/stat, ported from uBCPU's CPUMonitor: the aggregate
// line plus one reading per core, as percentages of the jiffies each cpu
// accumulated since the previous read. Also carries /proc/loadavg for the
// panel, as the uBCPU menu did.
Item {
  id: root

  // Wired by the shared sampler hub: how many widget instances are watching,
  // and the polling interval they settled on.
  property int requests: 0
  property int intervalMs: 2000

  readonly property bool active: requests > 0

  // Latest snapshot: { usage: number|null, cores: [{id, usage}], load: [n1,n2,n3]|null }
  property var reading: null
  property bool available: false
  // Populated with a diagnostic reason key when available is false.
  property string reason: ""

  // Rolling window of aggregate usage, oldest first (shared graph data).
  property var history: []

  property var prevTotals: null
  property real lastSampleAt: 0

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    // Read the counters now, then again shortly after: the second read is
    // what turns cumulative jiffies into a usage percentage, so the widget
    // has a real number within a quarter second instead of after one full
    // interval.
    sample()
    prime.restart()
  }

  function deactivate() {
    prime.stop()
    prevTotals = null
    history = []
    available = false
    reason = ""
  }

  function forceSample() {
    if (active) sample()
  }

  function sample() {
    statFile.reload()
    loadavgFile.reload()
  }

  function ingestStat() {
    var now = Date.now()
    var dt = lastSampleAt > 0 ? (now - lastSampleAt) / 1000 : 0
    // Every read becomes the baseline for the next one, even when this one
    // had no elapsed time to measure a rate over (the activation prime).
    lastSampleAt = now
    var parsed = Model.parseCpuStat(statFile.text(), prevTotals)
    prevTotals = parsed.next
    if (dt >= 0.15 && parsed.usage !== null) {
      available = true
      reason = ""
      pushHistory(parsed.usage)
      reading = {
        usage: parsed.usage,
        cores: parsed.cores,
        load: reading ? reading.load : null
      }
    }
  }

  function ingestLoadavg() {
    var load = Model.parseLoadavg(loadavgFile.text())
    if (!reading) {
      if (load) reading = { usage: null, cores: [], load: load }
    } else if (load) {
      reading = { usage: reading.usage, cores: reading.cores, load: load }
    }
  }

  function pushHistory(value) {
    var next = history.slice(0)
    next.push(value)
    if (next.length > Model.HISTORY) next = next.slice(next.length - Model.HISTORY)
    history = next
  }

  // The prime read sets lastSampleAt; the first interval tick then has a
  // real elapsed time to divide by.
  Timer {
    id: prime
    interval: 250
    onTriggered: root.forceSample()
  }

  Timer {
    id: tick
    interval: root.intervalMs
    running: root.active
    repeat: true
    onTriggered: root.forceSample()
  }

  FileView {
    id: statFile
    path: "/proc/stat"
    watchChanges: false
    printErrors: false
    onLoaded: root.ingestStat()
    onLoadFailed: {
      // /proc/stat exists wherever Linux does; failing to read it means the
      // process is out of fds or /proc is not mounted, which is worth saying.
      root.available = false
      root.reason = "procUnavailable"
    }
  }

  FileView {
    id: loadavgFile
    path: "/proc/loadavg"
    watchChanges: false
    printErrors: false
    onLoaded: root.ingestLoadavg()
  }
}
