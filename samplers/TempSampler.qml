import QtQuick
import Quickshell.Io
import "../Model.js" as Model

// Temperatures from three sources, merged into one reading per sweep:
//
//   lm_sensors — `sensors -j` chips (the original source, every tick)
//   NVIDIA     — `nvidia-smi --query-gpu=name,temperature.gpu,fan.speed`
//                (the driver's GPUs; every tick)
//   Areca      — `arcctl` "hw info" over sudo (the RAID controller's
//                hardware monitor; every 10 sweeps, it is a slow CLI)
//
// Every command runs under `timeout` so a hanging sensor bus or driver
// can't stall the tick. A source that stops producing readable output keeps
// its last good group on screen for three failures, then drops out of the
// merge; the lm_sensors source additionally keeps uBTEMP's available/reason/
// retry behavior for the panel's "no sensors" explanation.
//
// Like `sensors`, nvidia-smi's 126/127 exit codes mean "not installed" —
// but unlike lm_sensors, these sources only affect their own group, so a
// missing one is absorbed by the failure counter rather than disabling the
// whole metric. arcctl is judged by its output alone: its CLI exits nonzero
// (255) on success, so the exit code says nothing.
Item {
  id: root

  property int requests: 0
  property int intervalMs: 2000
  readonly property bool active: requests > 0

  // { groups: [merged] } — same shape as before, more groups in it.
  property var reading: null
  property bool available: false
  property string reason: ""

  property var history: []
  property int retryIn: 0
  property int failures: 0

  // Last good group per source, plus the consecutive-failure counts that
  // decide when a group drops out of the merge.
  property var sensorsGroups: null
  property var nvidiaGroup: null
  property var arecaGroup: null
  property int nvidiaFailures: 0
  property int arecaFailures: 0

  property int sweeps: 0
  property real lastHistoryAt: 0

  onActiveChanged: if (active) activate(); else deactivate()
  onIntervalMsChanged: if (tick.running) tick.restart()

  function activate() {
    sweeps = 0
    retryIn = 0
    failures = 0
    nvidiaFailures = 0
    arecaFailures = 0
    sample()
  }

  function deactivate() {
    history = []
    available = false
    reason = ""
    sensorsGroups = null
    nvidiaGroup = null
    arecaGroup = null
  }

  function forceSample() {
    if (active) sample()
  }

  function sample() {
    if (retryIn > 0) {
      retryIn--
      return
    }
    sweeps++
    if (!sensorsProc.running) {
      sensorsStarted = false
      sensorsProc.running = true
    }
    if (!nvidiaProc.running) {
      nvidiaStarted = false
      nvidiaParsed = false
      nvidiaProc.running = true
    }
    if (sweeps % 10 === 1 && !arcctlProc.running) {
      arcStarted = false
      arcParsed = false
      arcctlProc.running = true
    }
    // Fan duty and mode from the kernel, not from `sensors` (see
    // Model.applyHwmonPwm for why). One fixed shell command, no variables.
    if (!pwmProc.running) pwmProc.running = true
  }

  // The merged reading is republished whenever any source lands — within a
  // sweep that is one coherent composition of all three. History pushes are
  // throttled to one per sweep window so three sources don't add three
  // points for one interval.
  function publish() {
    var merged = Model.mergeGroups(sensorsGroups, nvidiaGroup, arecaGroup)
    reading = { groups: merged }

    var now = Date.now()
    if (lastHistoryAt > 0 && now - lastHistoryAt < intervalMs / 3) return
    var hottest = Model.maxTemp(merged)
    if (hottest === null) return
    lastHistoryAt = now
    var next = history.slice(0)
    next.push(hottest)
    if (next.length > Model.HISTORY) next = next.slice(next.length - Model.HISTORY)
    history = next
  }

  // Last good groups as `sensors` gave them; the hwmon pwm table is applied
  // at publish so a fresh duty read shows without waiting for `sensors`.
  property var sensorsParsed: null
  property string hwmonPwm: ""

  function refreshSensorsGroups() {
    sensorsGroups = sensorsParsed === null ? null : Model.applyHwmonPwm(sensorsParsed, hwmonPwm)
  }

  function ingest(raw) {
    var groups = Model.applyHwmonPwm(Model.parseSensorsJson(raw), hwmonPwm)
    if (groups && groups.length > 0) {
      failures = 0
      available = true
      reason = ""
      sensorsParsed = Model.parseSensorsJson(raw)
      refreshSensorsGroups()
      publish()
    } else {
      // Unparseable or sensorless output: keep the last good groups on
      // screen, but count the failure so a permanently absent `sensors`
      // eventually stops being probed and its group drops from the merge.
      failures++
      if (failures === 1 && !available) {
        available = false
        reason = "noSensors"
      }
      if (failures >= 3) {
        available = false
        reason = "noSensors"
        retryIn = 300 // sweeps, not seconds: ~10 min at 2s
        sensorsGroups = null
        sensorsParsed = null
      }
      publish()
    }
  }

  property bool sensorsStarted: false
  property bool nvidiaStarted: false
  property bool nvidiaParsed: false
  property bool arcStarted: false
  property bool arcParsed: false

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
        root.sensorsGroups = null
        root.publish()
      }
    }
  }

  Process {
    id: nvidiaProc
    command: ["timeout", "5", "nvidia-smi", "--query-gpu", "name,temperature.gpu,fan.speed",
      "--format=csv,noheader,nounits"]
    onStarted: root.nvidiaStarted = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (!root.nvidiaStarted) return
        var group = Model.parseNvidiaTemp(text)
        root.nvidiaParsed = group !== null
        if (group !== null) {
          root.nvidiaFailures = 0
          root.nvidiaGroup = group
          root.publish()
        }
      }
    }
    onExited: function(exitCode, exitStatus) {
      // Counted here, once per run, whether nvidia-smi exited nonzero or
      // handed back output the parser could not read.
      if (!root.nvidiaStarted || root.nvidiaParsed) return
      root.nvidiaFailures++
      if (root.nvidiaFailures >= 3) root.nvidiaGroup = null
      root.publish()
    }
  }

  Process {
    id: arcctlProc
    // A root-owned wrapper feeds "hw info" to the interactive CLI and
    // prints once; no stdin handling here. arcctl exits nonzero even on
    // success, so the parser, not the exit code, decides.
    command: ["/home/user/.local/bin/omwatch-areca-hw"]
    onStarted: root.arcStarted = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (!root.arcStarted) return
        var group = Model.parseArecaHw(text)
        root.arcParsed = group !== null
        if (group !== null) {
          root.arecaFailures = 0
          root.arecaGroup = group
          root.publish()
        }
      }
    }
    onExited: function(exitCode, exitStatus) {
      if (!root.arcStarted || root.arcParsed) return
      root.arecaFailures++
      if (root.arecaFailures >= 3) root.arecaGroup = null
      root.publish()
    }
  }

  Process {
    id: pwmProc
    // Fixed command, nothing interpolated: every pwm file under hwmon with
    // its chip name, raw value and enable mode, one per line.
    command: ["sh", "-c",
      "for f in /sys/class/hwmon/hwmon*/pwm[0-9]*; do case \"$f\" in *_*) continue ;; esac; " +
      "echo \"$(cat \"${f%pwm*}name\") $(basename \"$f\") $(cat \"$f\") $(cat \"${f}_enable\" 2>/dev/null)\"; done"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        root.hwmonPwm = text
        root.refreshSensorsGroups()
        root.publish()
      }
    }
  }
}
