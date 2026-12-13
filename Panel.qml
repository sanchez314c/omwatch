import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model
import "samplers"

// omwatch's dropdown panel. One instance of this file per bar widget; every
// instance showing the same metric reads the one shared sampler, so a second
// widget (or a second monitor's bar) adds no /proc reads and no processes.
//
// The bar label also comes from here: BarWidget.qml binds its button to
// `label`/`labelColor` below, the way the weather widget does.
Panel {
  id: root
  moduleName: "heathen.omwatch"

  property var anchorItem: null

  // The bar tracks the widget mounted in its slot — BarWidget.qml — not this
  // nested panel, so the popout coordinator (and the open-panel dot) needs
  // the widget as the panel's identity.
  property var hostWidget: null
  readonly property var barIdentity: hostWidget || root

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  // ---------------------------------------------------------------- settings

  readonly property string metric: Model.normalizeMetric(setting("metric", "cpu"))
  readonly property int intervalSec: {
    var n = parseInt(setting("interval", 2), 10)
    return (isFinite(n) && n > 0) ? Math.min(60, n) : 2
  }

  // ---------------------------------------------------------------- lifecycle

  function samplerFor(name) {
    switch (name) {
      case "cpu": return OmwatchSamplers.cpu
      case "memory": return OmwatchSamplers.memory
      case "gpu": return OmwatchSamplers.gpu
      case "disk": return OmwatchSamplers.disk
      case "net": return OmwatchSamplers.net
      case "temp": return OmwatchSamplers.temp
    }
    return OmwatchSamplers.cpu
  }

  readonly property var sampler: samplerFor(metric)

  // The metric currently holding this panel's sampler request. Deliberately
  // NOT a binding on `metric`: it must keep naming the old subscription
  // until reacquire() has released it, or a settings change would release
  // the metric it just acquired.
  property string heldMetric: ""
  property bool reacquirePending: false

  function scheduleReacquire() {
    if (reacquirePending) return
    reacquirePending = true
    Qt.callLater(reacquire)
  }

  function reacquire() {
    reacquirePending = false
    // Acquire the new subscription before releasing the old one, so a
    // widget that is its metric's only holder never drops the count to
    // zero mid-change — that would stop the sampler and clear its history.
    OmwatchSamplers.acquire(metric, intervalSec * 1000)
    OmwatchSamplers.release(heldMetric)
    heldMetric = metric
  }

  Component.onCompleted: {
    heldMetric = metric
    OmwatchSamplers.acquire(metric, intervalSec * 1000)
  }
  Component.onDestruction: OmwatchSamplers.release(heldMetric)
  onMetricChanged: { scheduleReacquire(); refreshTempGroups() }
  onIntervalSecChanged: scheduleReacquire()

  // ---------------------------------------------------------------- theming

  readonly property color foreground: bar ? bar.foreground : Commons.Color.foreground
  readonly property color errorColor: bar ? bar.urgent : Commons.Color.urgent
  readonly property color mutedColor: Qt.darker(foreground, 1.5)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family

  function levelColor(level) {
    return Model.colorForLevel(level, foreground.toString(), errorColor.toString())
  }

  function fmt(value, decimals) {
    return Commons.I18n.formatNumber(value, decimals)
  }

  // ------------------------------------------------------------ fan control

  // The root helper that applies pwm writes. Probed once (FileView): when
  // it is missing, or a run exits nonzero, controllable fans show
  // "Fan control unavailable" instead of a slider.
  readonly property string fanctlPath: "/home/user/.local/bin/omwatch-fanctl"
  property bool fanctlInstalled: false

  // The user's names for fan channels, re-read whenever the file changes.
  readonly property string fanNamesPath: Quickshell.env("HOME") + "/.config/omwatch/fan-names.json"
  property var fanNames: ({})

  FileView {
    id: fanNamesFile
    path: root.fanNamesPath
    printErrors: false
    watchChanges: true
    onLoaded: root.fanNames = Model.parseFanNames(fanNamesFile.text())
    onLoadFailed: root.fanNames = ({})
  }

  FileView {
    path: root.fanctlPath
    printErrors: false
    onLoaded: root.fanctlInstalled = true
    onLoadFailed: root.fanctlInstalled = false
  }

  // One fan row's value: "818 rpm   43%" — RPM when the source reports it,
  // duty as a percent when a pwm exists (NVIDIA fans are percent only).
  // RPM 0 is a real reading and is shown as 0.
  function fanValueText(fan) {
    if (!fan) return "—"
    var parts = []
    if (fan.rpm !== null && fan.rpm !== undefined)
      parts.push(Commons.I18n.formatNumber(fan.rpm, 0) + " rpm")
    var percent = fan.pwmPercent !== null && fan.pwmPercent !== undefined
      ? fan.pwmPercent
      : (fan.pwm !== null && fan.pwm !== undefined ? Model.fanPercent(fan.pwm) : null)
    if (percent !== null) parts.push(Model.formatPercent(percent, fmt))
    return parts.length > 0 ? parts.join("   ") : "—"
  }

  // The live readback beside the fan slider: RPM plus the pwm the sensors
  // sees right now.
  function fanLiveText(fan) {
    if (!fan) return "—"
    var parts = []
    if (fan.rpm !== null && fan.rpm !== undefined)
      parts.push(Commons.I18n.formatNumber(fan.rpm, 0) + " rpm")
    if (fan.pwm !== null && fan.pwm !== undefined)
      parts.push(Model.formatPercent(Model.fanPercent(fan.pwm), fmt))
    return parts.length > 0 ? parts.join("   ") : "—"
  }

  // ---------------------------------------------------------------- data view

  readonly property var reading: sampler.reading

  // Detail sections bind through these, so a reading of another metric's
  // shape (mid-swap, while the Loader trades content) can never reach a
  // section that expects a different one.
  readonly property var cpuReading: metric === "cpu" && reading ? reading : null
  readonly property var memReading: metric === "memory" && reading ? reading : null
  readonly property var gpuReading: metric === "gpu" && reading ? reading : null
  readonly property var diskReading: metric === "disk" && reading ? reading : null
  readonly property var netReading: metric === "net" && reading ? reading : null
  readonly property var tempReading: metric === "temp" && reading ? reading : null
  readonly property bool hasData: sampler.available && reading !== null

  // The temp detail's chip list, frozen by structure: the sampler republishes
  // fresh objects every sweep, and rebuilding the delegates each time would
  // kill a fan slider mid-drag. The list identity only changes when the
  // chip/entry/fan structure does; row VALUES re-resolve per sweep from
  // tempReading through the lookups below, so they stay live.
  property var tempGroups: []
  property string _tempGroupsShape: ""
  onTempReadingChanged: refreshTempGroups()

  function refreshTempGroups() {
    var groups = tempReading ? (tempReading.groups || []) : []
    var shape = ""
    for (var i = 0; i < groups.length; i++) {
      shape += groups[i].chip + "|" + (groups[i].entries || []).map(function(e) { return e.label }).join(",")
      shape += "|" + (groups[i].fans || []).map(function(f) { return f.label }).join(",") + ";"
    }
    if (shape === _tempGroupsShape) return
    _tempGroupsShape = shape
    tempGroups = groups
  }

  // Live lookups behind the frozen delegates: the fresh group/entry/fan for
  // a chip and label, straight from the current reading.
  function tempGroupFor(chip) {
    var groups = tempReading ? (tempReading.groups || []) : []
    for (var i = 0; i < groups.length; i++)
      if (groups[i].chip === chip) return groups[i]
    return null
  }

  function tempEntryFor(chip, label) {
    var group = tempGroupFor(chip)
    if (!group) return null
    var entries = group.entries || []
    for (var i = 0; i < entries.length; i++)
      if (entries[i].label === label) return entries[i]
    return null
  }

  function tempFanFor(chip, label) {
    var group = tempGroupFor(chip)
    if (!group) return null
    var fans = group.fans || []
    for (var i = 0; i < fans.length; i++)
      if (fans[i].label === label) return fans[i]
    return null
  }

  // The number the bar label and the history graph show (may be null).
  readonly property var primaryValue: Model.primaryValue(metric, reading)

  // History graph scaling: percentages against 100, temperatures against at
  // least 100°C, byte rates against the peak seen in the window.
  readonly property real graphCeiling: {
    if (metric === "cpu" || metric === "memory" || metric === "gpu") return 100
    var hist = sampler.history
    var peak = 0
    for (var i = 0; i < hist.length; i++) peak = Math.max(peak, hist[i])
    if (metric === "temp") return Math.max(100, peak * 1.1)
    return Math.max(1024, peak * 1.15)
  }

  // Where the warning threshold sits on the graph, as a fraction of its
  // height; -1 for metrics that have none (a fast disk or link is not in
  // itself a warning).
  readonly property real warnFraction: {
    var warnAt = { cpu: 80, memory: 85, gpu: 75, temp: 75 }
    var warn = warnAt[metric]
    return warn === undefined ? -1 : warn / graphCeiling
  }

  readonly property int level: Model.metricLevel(metric, reading)

  // ---------------------------------------------------------------- bar label

  readonly property string label: {
    if (!hasData || primaryValue === null) {
      if (metric === "cpu") return "CPU —"
      if (metric === "memory") return "RAM —"
      if (metric === "gpu") return "GPU —"
      return "—"
    }
    switch (metric) {
      case "cpu": return "CPU " + Model.formatPercent(primaryValue, fmt)
      case "memory": return "RAM " + Model.formatPercent(primaryValue, fmt)
      case "gpu": return "GPU " + Model.formatPercent(primaryValue, fmt)
      case "temp": return Model.formatTemp(primaryValue, fmt)
      case "net": return "↓" + Model.compactRate(reading.rxRate, fmt)
        + " ↑" + Model.compactRate(reading.txRate, fmt)
      case "disk": return "R" + Model.compactRate(reading.readRate, fmt)
        + " W" + Model.compactRate(reading.writeRate, fmt)
    }
    return "—"
  }

  readonly property color labelColor: levelColor(level)
  readonly property string tooltip: strings.t("tooltip." + metric)

  // ---------------------------------------------------------------- panel API

  function open() {
    root.controller.show()
  }

  function close() {
    root.controller.hide()
  }

  function toggle() {
    root.opened ? close() : open()
  }

  function refresh() {
    OmwatchSamplers.resample(metric)
  }

  function switchPanel(direction) {
    if (root.bar && typeof root.bar.switchPanelFrom === "function")
      return root.bar.switchPanelFrom(root.barIdentity, direction)
    return false
  }

  // Forwarded so this widget can stand in for the panel as the bar's popout
  // identity: Bar.requestPopout prefers closeForPopoutSwitch over close.
  property bool popoutSwitchClosing: false

  function closeForPopoutSwitch() {
    popoutSwitchClosing = true
    close()
    Qt.callLater(function() { popoutSwitchClosing = false })
  }

  // ---------------------------------------------------------------- summary

  function summaryLine() {
    if (!hasData) return ""
    switch (metric) {
      case "cpu": {
        if (!cpuReading || !cpuReading.load) return ""
        return cpuReading.load.map(function(n) { return Commons.I18n.formatNumber(n, 2) }).join("  ")
      }
      case "memory":
        return memReading
          ? Model.formatBytes(memReading.used, fmt) + " / " + Model.formatBytes(memReading.total, fmt)
          : ""
      case "gpu":
        return gpuReading
          ? (gpuReading.gpus.length === 1
              ? gpuReading.gpus[0].name
              : strings.tn("panel.gpuCount", gpuReading.gpus.length).arg(Commons.I18n.formatNumber(gpuReading.gpus.length)))
          : ""
      case "disk":
        return diskReading
          ? "R " + Model.formatRate(diskReading.readRate, fmt) + "   W " + Model.formatRate(diskReading.writeRate, fmt)
          : ""
      case "net":
        return netReading
          ? "↓ " + Model.formatRate(netReading.rxRate, fmt) + "   ↑ " + Model.formatRate(netReading.txRate, fmt)
          : ""
      case "temp": {
        if (!tempReading) return ""
        var sensors = 0
        for (var i = 0; i < tempReading.groups.length; i++) sensors += tempReading.groups[i].entries.length
        return strings.tn("panel.sensorCount", sensors).arg(Commons.I18n.formatNumber(sensors))
      }
    }
    return ""
  }

  // ---------------------------------------------------------------- content

  KeyboardPanel {
    id: panel
    anchorItem: root.anchorItem
    owner: root.barIdentity
    bar: root.bar
    open: root.opened
    centerOnBar: false
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(430))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight)

    content: PanelKeyCatcher {
      id: keyCatcher
      implicitHeight: detailColumn.implicitHeight
      anchors.fill: parent
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }
      onActivateRequested: root.refresh()

      Flickable {
        id: detailScroll
        anchors.fill: parent
        contentWidth: width
        contentHeight: detailColumn.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        interactive: contentHeight > height

        Column {
          id: detailColumn
          width: detailScroll.width
          spacing: Style.space(14)

          // ---- Hero: metric name, the headline number, one summary line.
          Column {
            width: parent.width
            spacing: Style.space(4)

            Text {
              textFormat: Text.PlainText
              text: strings.t("metric." + root.metric).toUpperCase()
              color: root.mutedColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.bodySmall
              font.letterSpacing: 1
            }

            Text {
              textFormat: Text.PlainText
              text: root.hasData && root.primaryValue !== null
                ? (root.metric === "temp"
                    ? Model.formatTemp(root.primaryValue, root.fmt)
                    : (root.metric === "net" || root.metric === "disk")
                      ? Model.formatRate(root.primaryValue, root.fmt)
                      : Model.formatPercent(root.primaryValue, root.fmt))
                : "—"
              color: root.hasData ? root.levelColor(root.level) : root.mutedColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.display
              font.bold: true
            }

            Text {
              visible: text !== ""
              textFormat: Text.PlainText
              text: root.summaryLine()
              color: root.mutedColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.bodySmall
            }
          }

          // ---- History: the primary value, last ~60 samples.
          HistoryGraph {
            width: parent.width
            values: root.sampler.history
            ceiling: root.graphCeiling
            warnFraction: root.warnFraction
            strokeColor: root.foreground
            fillColor: root.foreground
          }

          Text {
            visible: root.hasData
            textFormat: Text.PlainText
            text: strings.tn("panel.history", root.sampler.history.length)
              .arg(Commons.I18n.formatNumber(root.sampler.history.length))
            color: root.mutedColor
            font.family: root.fontFamily
            font.pixelSize: Style.font.caption
          }

          // ---- Why there is no number, when there is no number.
          Rectangle {
            visible: !root.hasData
            width: parent.width
            height: unavailableText.implicitHeight + Style.space(16)
            radius: Style.cornerRadius
            color: Util.alpha(root.foreground, 0.05)

            Text {
              id: unavailableText
              anchors.centerIn: parent
              width: parent.width - Style.space(24)
              horizontalAlignment: Text.AlignHCenter
              wrapMode: Text.WordWrap
              textFormat: Text.PlainText
              text: root.sampler.reason !== ""
                ? strings.t("missing." + root.sampler.reason)
                : strings.t("panel.noData")
              color: root.mutedColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.bodySmall
              font.italic: true
            }
          }

          // ---- Metric detail.
          Loader {
            width: parent.width
            sourceComponent: {
              switch (root.metric) {
                case "cpu": return cpuDetail
                case "memory": return memoryDetail
                case "gpu": return gpuDetail
                case "disk": return diskDetail
                case "net": return netDetail
                case "temp": return tempDetail
              }
              return null
            }
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------- pieces

  component HistoryGraph: Canvas {
    id: graph

    property var values: []
    property real ceiling: 100
    property real warnFraction: -1
    property color strokeColor: "#ffffff"
    property color fillColor: "#ffffff"

    implicitHeight: Style.space(40)

    onValuesChanged: requestPaint()
    onCeilingChanged: requestPaint()
    onWarnFractionChanged: requestPaint()
    onPaint: {
      var ctx = getContext("2d")
      ctx.clearRect(0, 0, width, height)
      var w = width
      var h = height
      if (w <= 0 || h <= 0) return

      if (warnFraction >= 0 && warnFraction <= 1) {
        ctx.strokeStyle = Util.alpha(strokeColor, 0.18)
        ctx.lineWidth = 1
        ctx.beginPath()
        var warnY = Math.round(h - h * warnFraction) + 0.5
        ctx.moveTo(0, warnY)
        ctx.lineTo(w, warnY)
        ctx.stroke()
      }

      var points = values || []
      if (points.length < 2) return
      var span = Math.max(1, Model.HISTORY - 1)
      var step = w / span
      var firstX = w - (points.length - 1) * step

      var peak = Math.max(1, ceiling)
      var toY = function(value) {
        var fraction = Math.max(0, Math.min(1, value / peak))
        return h - fraction * h
      }

      // Soft area fill under the line.
      ctx.fillStyle = Util.alpha(fillColor, 0.10)
      ctx.beginPath()
      ctx.moveTo(firstX, h)
      for (var i = 0; i < points.length; i++) ctx.lineTo(firstX + i * step, toY(points[i]))
      ctx.lineTo(firstX + (points.length - 1) * step, h)
      ctx.closePath()
      ctx.fill()

      ctx.strokeStyle = strokeColor
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(firstX, toY(points[0]))
      for (var j = 1; j < points.length; j++) ctx.lineTo(firstX + j * step, toY(points[j]))
      ctx.stroke()
    }
  }

  // A thin horizontal gauge. `fraction` is clamped to 0..1; the bar takes
  // the theme color for the state it is in.
  component MeterBar: Rectangle {
    id: meter

    property real fraction: 0
    property color barColor: "#ffffff"

    radius: Math.max(2, Math.floor(Style.cornerRadius / 2))
    color: Util.alpha(barColor, 0.10)

    Rectangle {
      width: Math.max(0, Math.min(1, parent.fraction)) * parent.width
      height: parent.height
      radius: parent.radius
      color: parent.barColor
    }
  }

  // A label on the left, a value on the right, one panel row.
  component KeyValueRow: Item {
    id: row

    property string label: ""
    property string value: ""
    property color valueColor: root.foreground

    width: parent ? parent.width : 0
    height: Math.max(rowLabel.implicitHeight, rowValue.implicitHeight)

    Text {
      id: rowLabel
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      textFormat: Text.PlainText
      text: row.label
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.bodySmall
    }

    Text {
      id: rowValue
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      textFormat: Text.PlainText
      text: row.value
      color: row.valueColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.body
    }
  }

  // One label + meter + value line (utilization, VRAM, a CPU core).
  component MeterRow: Item {
    id: meterRow

    property string label: ""
    property real fraction: 0
    property string value: ""
    property color barColor: root.foreground
    property real labelWidth: Style.space(38)

    width: parent ? parent.width : 0
    height: Math.max(Style.space(14), meterRowValue.implicitHeight)

    Text {
      id: meterRowLabel
      anchors.left: parent.left
      anchors.verticalCenter: parent.verticalCenter
      width: meterRow.labelWidth
      textFormat: Text.PlainText
      text: meterRow.label
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.bodySmall
    }

    MeterBar {
      id: meterRowBar
      anchors.left: meterRowLabel.right
      anchors.leftMargin: Style.space(6)
      anchors.right: meterRowValue.left
      anchors.rightMargin: Style.space(6)
      anchors.verticalCenter: parent.verticalCenter
      height: Style.space(4)
      fraction: meterRow.fraction
      barColor: meterRow.barColor
    }

    Text {
      id: meterRowValue
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      textFormat: Text.PlainText
      text: meterRow.value
      color: meterRow.barColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.body
    }
  }

  // One controllable fan: mode readback, an Auto button, and the duty
  // slider. The slider spans 0-100% but applies Model.fanFloor on release —
  // requests never drop below the 20% stall floor — and only release
  // applies: dragging never writes. In manual mode the thumb sits on the
  // value that was sent while the text beside it shows the pwm the sensors
  // reads back; a successful write forces one fresh sample so both catch up.
  component FanControlRow: Column {
    id: fanRow

    // { chip, fan } from the frozen structure list; the live fan object is
    // resolved fresh from the current sweep so pwm/mode follow the sensors.
    required property var modelData
    readonly property string chip: modelData.chip
    readonly property var identity: modelData.fan
    readonly property var fan: root.tempFanFor(chip, identity.label) || identity

    // A fanctl run that exited nonzero: controls give way to the
    // unavailable note for this fan until the panel is rebuilt.
    property bool failed: false
    property real sentPercent: -1

    readonly property bool helperReady: root.fanctlInstalled && !failed
    // A pwm channel whose tach reads 0 still gets its slider: a fan with
    // no speed wire on it cannot be seen spinning, and stays controllable.
    readonly property bool empty: fan.rpm === 0
    readonly property bool controllable: helperReady
      && fan.controllable === true && !!fan.hwmon && !!fan.pwmName
    readonly property bool manual: controllable && fan.pwmEnable === 1
    readonly property real livePercent: (fan.pwm === null || fan.pwm === undefined)
      ? -1 : Model.fanPercent(fan.pwm)
    readonly property real thumbPercent: (manual && sentPercent >= 0)
      ? sentPercent
      : (livePercent >= 0 ? livePercent : 0)

    width: parent ? parent.width : 0
    spacing: Style.space(4)

    Text {
      visible: !fanRow.controllable
      textFormat: Text.PlainText
      text: strings.t("panel.fanControlUnavailable")
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      font.italic: true
    }

    Item {
      visible: fanRow.controllable
      width: parent.width
      height: Math.max(autoButton.implicitHeight, modeText.implicitHeight)

      Button {
        id: autoButton
        anchors.left: parent.left
        anchors.verticalCenter: parent.verticalCenter
        text: strings.t("panel.fanAuto")
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: fanRow.applyAuto()
      }

      Text {
        id: modeText
        anchors.left: autoButton.right
        anchors.leftMargin: Style.space(8)
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        // Which fan this row drives, then the driver's word from the fresh
        // pwmN_enable readback: a chip with several channels is otherwise
        // a stack of identical sliders.
        text: Model.fanTitle(fanRow.chip, fanRow.identity.label, root.fanNames) + "   " + strings.t(fanRow.manual ? "panel.fanManual" : "panel.fanAuto")
        color: root.mutedColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
      }
    }

    Item {
      visible: fanRow.controllable
      width: parent.width
      height: Style.space(22)

      PanelSlider {
        id: dutySlider
        anchors.left: parent.left
        anchors.right: liveText.left
        anchors.rightMargin: Style.space(8)
        anchors.verticalCenter: parent.verticalCenter
        bar: root.bar
        minimum: 0
        maximum: 100
        step: 1
        integer: true
        value: fanRow.thumbPercent
        onReleased: function(v) { fanRow.applyDuty(v) }
      }

      Text {
        id: liveText
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        text: root.fanLiveText(fanRow.fan)
        color: root.mutedColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
      }
    }

    Process {
      id: fanctlProc
      onExited: function(exitCode, exitStatus) {
        if (exitCode !== 0) {
          fanRow.failed = true
          return
        }
        // The write landed: force one fresh sample so the mode and duty
        // read back from sensors right away.
        root.refresh()
      }
      stdout: StdioCollector {
        waitForEnd: true
      }
    }

    function applyDuty(percent) {
      var floored = Model.fanFloor(percent)
      var raw = Model.fanDuty(floored)
      if (raw === null) return
      sentPercent = floored
      runFanctl(["set", fanRow.fan.hwmon, fanRow.fan.pwmName, String(raw)])
    }

    function applyAuto() {
      runFanctl(["auto", fanRow.fan.hwmon, fanRow.fan.pwmName])
    }

    // argv arrays only, `timeout` in front, fixed helper path — the helper
    // arguments are hwmon/pwm names read from the sensors, never shell text.
    function runFanctl(args) {
      if (fanctlProc.running) return
      fanctlProc.command = ["timeout", "5", root.fanctlPath].concat(args)
      fanctlProc.running = true
    }
  }

  // ------------------------------------------------------------- CPU detail

  Component {
    id: cpuDetail

    Column {
      width: parent ? parent.width : 0
      spacing: Style.space(4)

      PanelSectionHeader {
        text: strings.tn("panel.coreCount", root.cpuReading ? root.cpuReading.cores.length : 0)
          .arg(Commons.I18n.formatNumber(root.cpuReading ? root.cpuReading.cores.length : 0))
      }

      Grid {
        id: coreGrid
        width: parent.width
        columns: (root.cpuReading && root.cpuReading.cores.length > 8) ? 2 : 1
        columnSpacing: Style.space(12)
        rowSpacing: Style.space(4)

        Repeater {
          model: root.cpuReading ? root.cpuReading.cores : []

          Item {
            id: coreRow
            required property var modelData
            width: coreGrid.columns === 1
              ? coreGrid.width
              : (coreGrid.width - coreGrid.columnSpacing) / 2
            height: Style.space(14)

            Text {
              id: coreName
              anchors.left: parent.left
              anchors.verticalCenter: parent.verticalCenter
              width: Style.space(24)
              textFormat: Text.PlainText
              text: Commons.I18n.formatNumber(coreRow.modelData.id)
              color: root.mutedColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
            }

            Text {
              id: coreValue
              anchors.right: parent.right
              anchors.verticalCenter: parent.verticalCenter
              textFormat: Text.PlainText
              text: Model.formatPercent(coreRow.modelData.usage, root.fmt)
              color: root.levelColor(Model.cpuLevel(coreRow.modelData.usage))
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
            }

            MeterBar {
              anchors.left: coreName.right
              anchors.leftMargin: Style.space(6)
              anchors.right: coreValue.left
              anchors.rightMargin: Style.space(6)
              anchors.verticalCenter: parent.verticalCenter
              height: Style.space(4)
              fraction: (coreRow.modelData.usage === null ? 0 : coreRow.modelData.usage) / 100
              barColor: root.levelColor(Model.cpuLevel(coreRow.modelData.usage))
            }
          }
        }
      }
    }
  }

  // ---------------------------------------------------------- memory detail

  Component {
    id: memoryDetail

    Column {
      width: parent ? parent.width : 0
      spacing: Style.space(6)

      MeterBar {
        width: parent.width
        height: Style.space(6)
        fraction: (root.memReading && root.memReading.percent !== null) ? root.memReading.percent / 100 : 0
        barColor: root.levelColor(Model.memLevel(root.memReading ? root.memReading.percent : null))
      }

      KeyValueRow {
        label: strings.t("panel.used")
        value: root.memReading ? (Model.formatBytes(root.memReading.used, root.fmt) + " · " + Model.formatPercent(root.memReading.percent, root.fmt)) : "—"
        valueColor: root.levelColor(Model.memLevel(root.memReading ? root.memReading.percent : null))
      }

      KeyValueRow {
        label: strings.t("panel.total")
        value: root.memReading ? Model.formatBytes(root.memReading.total, root.fmt) : "—"
      }

      KeyValueRow {
        label: strings.t("panel.available")
        value: root.memReading ? Model.formatBytes(root.memReading.available, root.fmt) : "—"
      }

      KeyValueRow {
        label: strings.t("panel.cached")
        value: root.memReading ? Model.formatBytes(root.memReading.cached, root.fmt) : "—"
      }

      KeyValueRow {
        label: strings.t("panel.swap")
        value: root.memReading && root.memReading.swapTotal > 0
          ? (Model.formatBytes(root.memReading.swapUsed, root.fmt) + " / " + Model.formatBytes(root.memReading.swapTotal, root.fmt)
            + " · " + Model.formatPercent(root.memReading.swapPercent, root.fmt))
          : "—"
        valueColor: root.levelColor(Model.memLevel(root.memReading ? root.memReading.swapPercent : null))
      }
    }
  }

  // ------------------------------------------------------------- GPU detail

  Component {
    id: gpuDetail

    Column {
      width: parent ? parent.width : 0
      spacing: Style.space(14)

      Repeater {
        model: root.gpuReading ? root.gpuReading.gpus : []

        Column {
          id: gpuCard
          required property var modelData
          width: parent ? parent.width : 0
          spacing: Style.space(6)

          Item {
            width: parent.width
            height: gpuName.implicitHeight

            Text {
              id: gpuName
              anchors.left: parent.left
              width: parent.width - gpuVendor.width - Style.space(8)
              textFormat: Text.PlainText
              text: gpuCard.modelData.name !== "" ? gpuCard.modelData.name : gpuCard.modelData.id
              color: root.foreground
              font.family: root.fontFamily
              font.pixelSize: Style.font.body
              font.bold: true
              elide: Text.ElideRight
            }

            Text {
              id: gpuVendor
              anchors.right: parent.right
              anchors.baseline: gpuName.baseline
              textFormat: Text.PlainText
              text: gpuCard.modelData.vendor
              color: root.mutedColor
              font.family: root.fontFamily
              font.pixelSize: Style.font.caption
            }
          }

          MeterRow {
            label: strings.t("panel.util")
            fraction: (gpuCard.modelData.util === null ? 0 : gpuCard.modelData.util) / 100
            value: Model.formatPercent(gpuCard.modelData.util, root.fmt)
            barColor: root.levelColor(Model.gpuLevel(gpuCard.modelData.util))
          }

          MeterRow {
            label: strings.t("panel.vram")
            fraction: (gpuCard.modelData.memUsedMb !== null && gpuCard.modelData.memTotalMb > 0)
              ? gpuCard.modelData.memUsedMb / gpuCard.modelData.memTotalMb : 0
            value: gpuCard.modelData.memUsedMb !== null
              ? (Model.formatMb(gpuCard.modelData.memUsedMb, root.fmt) + " / " + Model.formatMb(gpuCard.modelData.memTotalMb, root.fmt))
              : "—"
            barColor: root.levelColor(Model.memLevel(
              gpuCard.modelData.memUsedMb !== null && gpuCard.modelData.memTotalMb > 0
                ? gpuCard.modelData.memUsedMb / gpuCard.modelData.memTotalMb * 100 : null))
          }

          KeyValueRow {
            label: strings.t("panel.temperature")
            value: Model.formatTemp(gpuCard.modelData.tempC, root.fmt)
            valueColor: root.levelColor(Model.tempLevel(gpuCard.modelData.tempC))
          }

          KeyValueRow {
            label: strings.t("panel.power")
            value: gpuCard.modelData.powerW !== null
              ? (Commons.I18n.formatNumber(gpuCard.modelData.powerW, 1) + " W") : "—"
          }
        }
      }

      // The K80 pair reports through the omwatch-k80 helper; when its 470
      // stack is down (usually after a reboot) the sampler keeps the 3090
      // but has no K80 rows to show, so say why instead of letting two
      // cards vanish silently.
      Text {
        visible: root.sampler.k80Down === true
        width: parent ? parent.width : 0
        textFormat: Text.PlainText
        text: "K80 pair: 470 stack down"
        color: root.mutedColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.bodySmall
        font.italic: true
      }
    }
  }

  // ------------------------------------------------------------- disk detail

  Component {
    id: diskDetail

    Column {
      width: parent ? parent.width : 0
      spacing: Style.space(4)

      KeyValueRow {
        label: strings.t("panel.readTotal")
        value: root.diskReading ? Model.formatRate(root.diskReading.readRate, root.fmt) : "—"
      }

      KeyValueRow {
        label: strings.t("panel.writeTotal")
        value: root.diskReading ? Model.formatRate(root.diskReading.writeRate, root.fmt) : "—"
      }

      PanelSectionHeader {
        text: strings.t("panel.devices")
        topPadding: Style.space(8)
      }

      Repeater {
        model: root.diskReading ? root.diskReading.devices : []

        KeyValueRow {
          id: diskRow
          required property var modelData
          label: diskRow.modelData.device
          value: "R " + Model.formatRate(diskRow.modelData.readRate, root.fmt)
            + "   W " + Model.formatRate(diskRow.modelData.writeRate, root.fmt)
        }
      }
    }
  }

  // -------------------------------------------------------------- net detail

  Component {
    id: netDetail

    Column {
      width: parent ? parent.width : 0
      spacing: Style.space(4)

      KeyValueRow {
        label: strings.t("panel.download")
        value: root.netReading ? Model.formatRate(root.netReading.rxRate, root.fmt) : "—"
      }

      KeyValueRow {
        label: strings.t("panel.upload")
        value: root.netReading ? Model.formatRate(root.netReading.txRate, root.fmt) : "—"
      }

      PanelSectionHeader {
        text: strings.t("panel.interfaces")
        topPadding: Style.space(8)
      }

      Repeater {
        model: root.netReading ? root.netReading.interfaces : []

        KeyValueRow {
          id: ifaceRow
          required property var modelData
          label: ifaceRow.modelData.name + (ifaceRow.modelData.bridge ? " ⤷" : "")
          value: "↓ " + Model.formatRate(ifaceRow.modelData.rxRate, root.fmt)
            + "   ↑ " + Model.formatRate(ifaceRow.modelData.txRate, root.fmt)
        }
      }
    }
  }

  // ------------------------------------------------------------- temp detail

  Component {
    id: tempDetail

    Column {
      width: parent ? parent.width : 0
      spacing: Style.space(12)

      Repeater {
        model: root.tempGroups

        Column {
          id: chipGroup
          required property var modelData
          readonly property string chip: modelData.chip
          width: parent ? parent.width : 0
          spacing: Style.space(4)

          PanelSectionHeader {
            text: Model.displayName(chipGroup.chip)
          }

          Repeater {
            model: chipGroup.modelData.entries

            KeyValueRow {
              id: sensorRow
              required property var modelData
              // Structure comes from the frozen list; the reading itself
              // resolves fresh from the current sweep.
              readonly property var entry: root.tempEntryFor(chipGroup.chip, modelData.label) || modelData
              label: Model.displayLabel(modelData.label)
              value: Model.formatTemp(entry.temp, root.fmt)
              valueColor: root.levelColor(Model.tempLevel(entry.temp))
            }
          }

          Repeater {
            model: chipGroup.modelData.fans || []

            KeyValueRow {
              id: fanInfoRow
              required property var modelData
              readonly property var fan: root.tempFanFor(chipGroup.chip, modelData.label) || modelData
              label: Model.fanTitle(chipGroup.chip, modelData.label, root.fanNames)
              value: root.fanValueText(fan)
            }
          }

          Repeater {
            model: (chipGroup.modelData.fans || []).filter(function(fan) {
              return fan.controllable === true
            }).map(function(fan) {
              return { chip: chipGroup.chip, fan: fan }
            })

            FanControlRow {}
          }
        }
      }
    }
  }
}
