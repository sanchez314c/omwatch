import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// Per-interface network rates from /proc/net/dev, ported from uBNET's
// NetworkMonitor: loopback and virtual interfaces skipped, interfaces
// enslaved to a bridge listed but left out of the totals (their traffic is
// already counted through the bridge), rates from counter deltas.
//
// Bridge membership is re-detected every few sweeps, since taps come and go
// with VMs. The sysfs walk warns on stderr about symlink loops (sysfs has
// them by design); stderr is dropped, only stdout is read.
Item {
  id: root

  property int requests: 0
  property int intervalMs: 2000
  readonly property bool active: requests > 0

  // Model.parseNetDev shape: { interfaces: [...], rxRate, txRate }
  property var reading: null
  property bool available: false
  property string reason: ""

  property var history: []

  property var prevStats: null
  property real lastSampleAt: 0
  property var bridgeMembers: []
  property int sweeps: 0

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    sweeps = 0
    refreshBridgeMembers()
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
    sweeps++
    if (sweeps % 10 === 0) refreshBridgeMembers()
    netdevFile.reload()
  }

  function refreshBridgeMembers() {
    if (!bridgeProc.running) bridgeProc.running = true
  }

  function ingest() {
    var now = Date.now()
    var dt = lastSampleAt > 0 ? (now - lastSampleAt) / 1000 : 0
    // Every read re-baselines, so the prime read feeds the next delta.
    lastSampleAt = now
    var parsed = Model.parseNetDev(netdevFile.text(), prevStats, dt, bridgeMembers)
    prevStats = parsed.next
    if (dt >= 0.15) {
      available = true
      reason = ""
      reading = parsed
      var total = parsed.rxRate + parsed.txRate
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
    id: netdevFile
    path: "/proc/net/dev"
    watchChanges: false
    printErrors: false
    onLoaded: root.ingest()
    onLoadFailed: {
      root.available = false
      root.reason = "procUnavailable"
    }
  }

  Process {
    id: bridgeProc
    command: ["find", "-L", "/sys/class/net", "-maxdepth", "2", "-name", "master"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.bridgeMembers = Model.parseBridgeMasters(text)
    }
  }
}
