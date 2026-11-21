import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// Per-device disk I/O rates from /proc/diskstats, ported from uBDISK's
// DiskMonitor: whole devices only (see Model.isWholeDisk), sector counters
// turned into byte rates over the elapsed time between reads.
Item {
  id: root

  property int requests: 0
  property int intervalMs: 2000
  readonly property bool active: requests > 0

  // Model.parseDiskstats shape: { devices: [...], readRate, writeRate }
  property var reading: null
  property bool available: false
  property string reason: ""

  property var history: []

  property var prevStats: null
  property real lastSampleAt: 0

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    sample()
    prime.restart()
  }

  function deactivate() {
    prime.stop()
    prevStats = null
    lastSampleAt = 0
    history = []
    available = false
    reason = ""
  }

  function forceSample() {
    if (active) sample()
  }

  function sample() {
    diskstatsFile.reload()
  }

  function ingest() {
    var now = Date.now()
    var dt = lastSampleAt > 0 ? (now - lastSampleAt) / 1000 : 0
    // Every read re-baselines, so the prime read feeds the next delta.
    lastSampleAt = now
    var parsed = Model.parseDiskstats(diskstatsFile.text(), prevStats, dt)
    prevStats = parsed.next
    if (dt >= 0.15) {
      available = true
      reason = ""
      reading = parsed
      var total = parsed.readRate + parsed.writeRate
      var next = history.slice(0)
      next.push(total)
      if (next.length > Model.HISTORY) next = next.slice(next.length - Model.HISTORY)
      history = next
    }
  }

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
    id: diskstatsFile
    path: "/proc/diskstats"
    watchChanges: false
    printErrors: false
    onLoaded: root.ingest()
    onLoadFailed: {
      root.available = false
      root.reason = "procUnavailable"
    }
  }
}
