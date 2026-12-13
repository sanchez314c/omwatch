import QtQuick
import Quickshell.Io
import "../Model.js" as Model
import "../TempModel.js" as TempModel

// Temperatures from five sources, merged into one reading per sweep:
//
//   lm_sensors — `sensors -j` chips (the original source, every tick)
//   NVIDIA     — `nvidia-smi --query-gpu=name,temperature.gpu,fan.speed`
//                (the driver's GPUs; every tick)
//   Areca      — `arcctl` "hw info" via the omwatch-areca-hw wrapper (the
//                RAID controller's hardware monitor; every 10 sweeps, it
//                is a slow CLI)
//   K80 pair   — the cached CSV the GPU sampler's omwatch-k80 helper
//                already refreshes (/run/user/1000/omwatch-k80.cache,
//                read every 5 sweeps). This widget NEVER launches the
//                helper: GpuSampler owns the poll, and a second launcher
//                would double the sudo spawns behind it. The cache's
//                mtime rides on line one; once nothing refreshes it
//                (GPU widget hidden, stack down, sleep) the K80 group
//                drops instead of showing dead values as current.
//   Drives     — omwatch-drive-temps (SMART temperatures for the SATA and
//                Areca-passthrough disks; every 10 sweeps, phased a
//                half-cycle off the Areca sweep so the two root helpers
//                never start together). It answers with only drives that
//                really reported, so the group is exactly what exists.
//
// Every external command runs under `timeout` so a hanging sensor bus,
// driver or disk cannot stall the tick. Each source counts failures on
// its own clock: three consecutive failures drop that source's last good
// group from the merge, and the retry clock then doubles per further drop
// (30 sweeps → 600 cap, TempModel.nextBackoffSweeps) instead of respawning
// a dead source every sweep. A success resets both the counter and the
// escalation. Before the drop, the last good group stays on screen for at
// most those three ticks — never silently forever. Sources are fully
// independent: one in backoff never starves the others (an earlier
// revision gated the whole sweep behind `sensors`' retry clock, freezing
// every source with it).
//
// Like `sensors`, nvidia-smi's 126/127 exit codes mean "not installed" —
// but these sources only affect their own group, so a missing one is
// absorbed by its own failure counter rather than disabling the metric.
// arcctl is judged by its output alone: its CLI exits nonzero (255) on
// success, so the exit code says nothing. The lm_sensors source keeps
// uBTEMP's available/reason behavior for the panel's "no sensors"
// explanation; the other sources live and die inside their groups.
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
  // The lm_sensors source's retry clock, in sweeps (also the gauge for the
  // panel's "no sensors" state — the only source with one).
  property int retryIn: 0
  property int failures: 0

  // Last good group per source, plus the consecutive-failure counts that
  // decide when a group drops out of the merge, the drop counts that
  // escalate each retry clock, and the clocks themselves.
  property var sensorsGroups: null
  property var nvidiaGroup: null
  property var arecaGroup: null
  property var k80Group: null
  property var driveGroup: null
  property int nvidiaFailures: 0
  property int arecaFailures: 0
  property int driveFailures: 0
  property int sensorsDrops: 0
  property int nvidiaDrops: 0
  property int arecaDrops: 0
  property int driveDrops: 0
  property int nvidiaRetryIn: 0
  property int arecaRetryIn: 0
  property int driveRetryIn: 0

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
    driveFailures = 0
    sensorsDrops = 0
    nvidiaDrops = 0
    arecaDrops = 0
    driveDrops = 0
    nvidiaRetryIn = 0
    arecaRetryIn = 0
    driveRetryIn = 0
    sample()
  }

  function deactivate() {
    history = []
    available = false
    reason = ""
    sensorsGroups = null
    nvidiaGroup = null
    arecaGroup = null
    k80Group = null
    driveGroup = null
  }

  function forceSample() {
    if (active) sample()
  }

  function sample() {
    sweeps++
    // One gate per source: a source in backoff just counts its clock down
    // and launches nothing, and never holds the others back.
    if (retryIn > 0) {
      retryIn--
    } else if (!sensorsProc.running) {
      sensorsStarted = false
      sensorsProc.running = true
    }
    if (nvidiaRetryIn > 0) {
      nvidiaRetryIn--
    } else if (!nvidiaProc.running) {
      nvidiaStarted = false
      nvidiaParsed = false
      nvidiaProc.running = true
    }
    if (arecaRetryIn > 0) {
      arecaRetryIn--
    } else if (sweeps % 10 === 1 && !arcctlProc.running) {
      arcStarted = false
      arcParsed = false
      arcctlProc.running = true
    }
    // Drives: the same slow clock as Areca, started a half-cycle later so
    // the two sudo helpers never launch on the same sweep. Sweep 1 is
    // exempt so the first paint has drive temps without a wait.
    if (driveRetryIn > 0) {
      driveRetryIn--
    } else if ((sweeps === 1 || sweeps % 10 === 6) && !driveProc.running) {
      driveStarted = false
      driveParsed = false
      driveProc.running = true
    }
    // The cache read is a stat+cat of a file the GPU sampler keeps fresh;
    // its cadence (10 s) matches the refresh, so more often buys nothing.
    if (sweeps % 5 === 1 && !k80Proc.running) {
      k80Started = false
      k80Proc.running = true
    }
    // Fan duty and mode from the kernel, not from `sensors` (see
    // Model.applyHwmonPwm for why). One fixed shell command, no variables.
    if (!pwmProc.running) pwmProc.running = true
  }

  // The shared failure rule for the optional sources: keep the last good
  // group on screen for three consecutive failures, then drop it from the
  // merge and start the exponential retry clock (reset by the next
  // success). Called with the source's property names.
  function noteSourceFailure(failProp, dropProp, retryProp, groupProp) {
    root[failProp] = root[failProp] + 1
    if (root[failProp] < 3) return
    root[groupProp] = null
    var drops = root[dropProp] + 1
    root[dropProp] = drops
    root[retryProp] = TempModel.nextBackoffSweeps(drops)
  }

  // The merged reading is republished whenever any source lands — within a
  // sweep that is one coherent composition of all of them. History pushes
  // are throttled to one per sweep window so five sources don't add five
  // points for one interval.
  function publish() {
    var merged = TempModel.mergeTempGroups(
      sensorsGroups, nvidiaGroup, arecaGroup, k80Group, driveGroup)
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
    var parsed = Model.parseSensorsJson(raw)
    var groups = parsed === null ? null : Model.applyHwmonPwm(parsed, hwmonPwm)
    if (groups && groups.length > 0) {
      failures = 0
      sensorsDrops = 0
      available = true
      reason = ""
      sensorsParsed = parsed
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
        retryIn = TempModel.nextBackoffSweeps(++sensorsDrops) // sweeps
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
  property bool driveStarted: false
  property bool driveParsed: false
  property bool k80Started: false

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
        var drops = root.sensorsDrops + 1
        root.sensorsDrops = drops
        root.retryIn = TempModel.nextBackoffSweeps(drops)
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
          root.nvidiaDrops = 0
          root.nvidiaGroup = group
          root.publish()
        }
      }
    }
    onExited: function(exitCode, exitStatus) {
      // Counted here, once per run, whether nvidia-smi exited nonzero or
      // handed back output the parser could not read.
      if (!root.nvidiaStarted || root.nvidiaParsed) return
      root.noteSourceFailure("nvidiaFailures", "nvidiaDrops", "nvidiaRetryIn", "nvidiaGroup")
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
          root.arecaDrops = 0
          root.arecaGroup = group
          root.publish()
        }
      }
    }
    onExited: function(exitCode, exitStatus) {
      if (!root.arcStarted || root.arcParsed) return
      root.noteSourceFailure("arecaFailures", "arecaDrops", "arecaRetryIn", "arecaGroup")
      root.publish()
    }
  }

  Process {
    id: driveProc
    // SMART temperatures for the SATA and Areca-passthrough disks, one
    // root helper run per poll; it self-escalates once, never spins up a
    // standby drive, and only prints drives that really reported.
    command: ["timeout", "25", "/home/user/.local/bin/omwatch-drive-temps"]
    onStarted: root.driveStarted = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (!root.driveStarted) return
        var group = TempModel.parseDriveTempsJson(text)
        root.driveParsed = group !== null
        if (group !== null) {
          root.driveFailures = 0
          root.driveDrops = 0
          root.driveGroup = group
          root.publish()
        }
      }
    }
    onExited: function(exitCode, exitStatus) {
      if (!root.driveStarted || root.driveParsed) return
      root.noteSourceFailure("driveFailures", "driveDrops", "driveRetryIn", "driveGroup")
      root.publish()
    }
  }

  Process {
    id: k80Proc
    // Read-only peek at the GPU sampler's cache: the mtime (epoch seconds)
    // on line one, the two dies' CSV below. Nothing here launches
    // omwatch-k80 — the K80s' sudo/namespace work belongs to GpuSampler's
    // 10 s poll, and a stale cache simply means nobody is refreshing it.
    command: ["sh", "-c",
      "stat -c %Y /run/user/1000/omwatch-k80.cache 2>/dev/null; " +
      "cat /run/user/1000/omwatch-k80.cache 2>/dev/null"]
    onStarted: root.k80Started = true
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (!root.k80Started) return
        root.k80Group = TempModel.parseK80CacheCsv(text, Date.now())
        root.publish()
      }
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
