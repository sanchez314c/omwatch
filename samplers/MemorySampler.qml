import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// RAM and swap from /proc/meminfo, ported from uBSYS's RAMMonitor: used is
// total - available, so page cache serving files doesn't read as pressure.
Item {
  id: root

  property int requests: 0
  property int intervalMs: 2000
  readonly property bool active: requests > 0

  // Model.parseMeminfo shape, byte counts plus derived percentages.
  property var reading: null
  property bool available: false
  property string reason: ""

  property var history: []

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    sample()
  }

  function deactivate() {
    history = []
    available = false
    reason = ""
  }

  function forceSample() {
    if (active) sample()
  }

  function sample() {
    meminfoFile.reload()
  }

  function ingest() {
    var parsed = Model.parseMeminfo(meminfoFile.text())
    if (parsed.total <= 0) {
      available = false
      reason = "procUnavailable"
      return
    }
    available = true
    reason = ""
    reading = parsed
    if (parsed.percent !== null) {
      var next = history.slice(0)
      next.push(parsed.percent)
      if (next.length > Model.HISTORY) next = next.slice(next.length - Model.HISTORY)
      history = next
    }
  }

  Timer {
    id: tick
    interval: root.intervalMs
    running: root.active
    repeat: true
    onTriggered: root.forceSample()
  }

  FileView {
    id: meminfoFile
    path: "/proc/meminfo"
    watchChanges: false
    printErrors: false
    onLoaded: root.ingest()
    onLoadFailed: {
      root.available = false
      root.reason = "procUnavailable"
    }
  }
}
