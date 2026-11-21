import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// Temperatures from `sensors -j` (lm_sensors' JSON output): chips with their
// temperature features, grouped and ordered the way uBTEMP grouped them.
// The brief's data logic port from uBTEMP is the grouping/threshold/range
// filtering (see Model.parseSensorsJson); reading hwmon directly is not
// needed when lm_sensors already aggregates it.
//
// Like nvidia-smi, `sensors` runs under `timeout` so a hanging sensor bus
// can't stall the tick, and exit 126/127 ("not installed") disables it for a
// long retry cycle instead of respawning it every two seconds.
Item {
  id: root

  property int requests: 0
  property int intervalMs: 2000
  readonly property bool active: requests > 0

  // { groups: [{chip, adapter, type, entries: [{label, temp, max, crit}]}] }
  property var reading: null
  property bool available: false
  property string reason: ""

  property var history: []
  property int retryIn: 0
  property int failures: 0

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    retryIn = 0
    failures = 0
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
    if (retryIn > 0) {
      retryIn--
      return
    }
    if (!sensorsProc.running) sensorsProc.running = true
  }

  property bool sensorsStarted: false

  function ingest(raw) {
    var groups = Model.parseSensorsJson(raw)
    if (groups && groups.length > 0) {
      failures = 0
      available = true
      reason = ""
      reading = { groups: groups }
      var hottest = Model.maxTemp(groups)
      if (hottest !== null) {
        var next = history.slice(0)
        next.push(hottest)
        if (next.length > Model.HISTORY) next = next.slice(next.length - Model.HISTORY)
        history = next
      }
    } else {
      // Unparseable or sensorless output: keep the last good reading on
      // screen, but count the failure so a permanently absent `sensors`
      // eventually stops being probed.
      failures++
      if (failures === 1 && !available) {
        available = false
        reason = "noSensors"
      }
      if (failures >= 3) {
        available = false
        reason = "noSensors"
        retryIn = 300 // sweeps, not seconds: ~10 min at 2s
      }
    }
  }

  Timer {
    id: tick
    interval: root.intervalMs
    running: root.active
    repeat: true
    onTriggered: root.forceSample()
  }

  Process {
    id: sensorsProc
    command: ["timeout", "5", "sensors", "-j"]
    onStarted: root.sensorsStarted = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: if (root.sensorsStarted) root.ingest(text)
    }
    onExited: function(exitCode, exitStatus) {
      if (exitCode === 126 || exitCode === 127) {
        root.available = false
        root.reason = "noSensors"
        root.retryIn = 300
      }
    }
  }
}
