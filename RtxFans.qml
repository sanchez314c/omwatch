import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// RTX 3090 fan control, as one standalone item for the panel agent to
// instantiate. Self-contained: its own tool probe, its own polling, its own
// parsing; filling the parent width and sizing itself through implicitHeight.
//
// Reads run unprivileged and never write: while the panel is open this only
// calls `omwatch-rtx-fans status --json`, which is a read. Sliders write on
// release only (dragging never does), the Auto and Curve buttons write on
// click only, and every write goes through the fixed helper path, which
// escalates itself and refuses anything the failsafe cannot guarantee.
//
// `panelOpen` (the panel agent binds it to the panel's opened state) gates
// every timer, poll and touch: closed means no processes and no heartbeat.
//
// While the panel shows a live override (manual or curve) each poll also
// refreshes the helper's heartbeat file; the helper's guard reverts to the
// driver when that heartbeat goes stale, so closing the panel hands the fans
// back to the driver within the stale window. The curve is the original
// fan_curve.py mod's temperature bands, opt-in here, never a default.
//
// The helper picks the card by the exact model name and UUID, so no other
// GPU (the K80 pair on this box) can ever be touched, and RPM comes back
// per fan through NVML when the driver reports it.
Item {
  id: root

  property var bar: null

  readonly property color foreground: bar ? bar.foreground : Commons.Color.foreground
  readonly property color errorColor: bar ? bar.urgent : Commons.Color.urgent
  readonly property color mutedColor: Qt.darker(foreground, 1.5)
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family

  // The deployed helper. Master Control installs tools/omwatch-rtx-fans here,
  // the same way as omwatch-k80; the panel never runs sudo itself.
  readonly property string toolPath: "/home/user/.local/bin/omwatch-rtx-fans"

  property bool toolInstalled: false
  property var st: null
  property string statusError: ""
  property string actionError: ""
  property string actionLabel: ""

  // The panel agent binds this to the panel's opened state (it passes
  // `panelOpen: root.opened`). Nothing polls, touches or refreshes while it
  // is false, so a closed panel never spawns a process and never refreshes
  // the helper's heartbeat behind the user's back.
  property bool panelOpen: false

  // Percent the sliders last sent, per fan, until the next status readback.
  property var sentFans: ({})

  // The card's two fans are driven together by default; one slider drives
  // both until the toggle splits them into per-fan sliders.
  property bool linked: true

  readonly property var manual: st && st.manual ? st.manual : null
  readonly property bool manualActive: manual ? manual.active === true : false
  readonly property bool curveActive: manualActive && manual.mode === "curve"
  readonly property bool writeActive: manualActive
  readonly property var fanRange: st && st.fanRange ? st.fanRange : { min: 30, max: 100 }

  implicitHeight: contentCol.implicitHeight
  width: parent ? parent.width : 0

  onVisibleChanged: if (visible) pollNow()
  onPanelOpenChanged: if (panelOpen) pollNow()

  Component.onCompleted: pollNow()

  function pollNow() {
    // The single refresh gate: closed or hidden means no process, no touch.
    if (!root.panelOpen || !root.visible) return
    if (statusProc.running) return
    var argv = ["timeout", "6", root.toolPath, "status", "--json"]
    // Heartbeat only while an override is live on screen. A bare load with
    // nothing running sends no touch and writes nothing.
    if (root.writeActive) argv.push("--touch")
    statusProc.command = argv
    statusProc.running = true
  }

  function runAction(argv, label) {
    if (actionProc.running) return
    root.actionLabel = label
    root.actionError = ""
    actionProc.command = ["timeout", "8", root.toolPath].concat(argv)
    actionProc.running = true
  }

  function setManualPercent(fan, pct) {
    var floored = Math.max(root.fanRange.min, Math.min(root.fanRange.max, pct))
    if (fan === null) {
      root.sentFans = { 0: floored, 1: floored }
      runAction(["manual", "--pct", String(Math.round(floored))], "manual " + Math.round(floored) + "%")
    } else {
      var next = {}
      for (var k in root.sentFans) next[k] = root.sentFans[k]
      next[fan] = floored
      root.sentFans = next
      runAction(["manual", "--fan", String(fan), "--pct", String(Math.round(floored))],
                "manual fan" + fan + " " + Math.round(floored) + "%")
    }
  }

  function setAuto() {
    root.sentFans = {}
    runAction(["auto"], "auto")
  }

  function setCurve() {
    root.sentFans = {}
    runAction(["manual", "--curve"], "curve")
  }

  // The fresh fan row from the current status; null when nothing is read yet.
  function liveFan(fan) {
    if (!root.st || !root.st.fans) return null
    for (var i = 0; i < root.st.fans.length; i++)
      if (root.st.fans[i].fan === fan) return root.st.fans[i]
    return null
  }

  function thumbPercent(fan) {
    var id = fan === null ? 0 : fan
    if (root.manualActive) {
      if (root.sentFans[id] !== undefined) return root.sentFans[id]
      if (root.curveActive && root.manual.curvePct !== null && root.manual.curvePct !== undefined)
        return root.manual.curvePct
      var fans = root.manual.fans || {}
      if (fans[String(id)] !== undefined && fans[String(id)] !== null) return fans[String(id)]
    }
    var live = liveFan(id)
    return live && live.percent !== null && live.percent !== undefined
      ? live.percent : root.fanRange.min
  }

  function fanReadback(fan) {
    var f = liveFan(fan)
    if (!f) return ""
    var parts = []
    if (f.percent !== null && f.percent !== undefined)
      parts.push(Commons.I18n.formatNumber(f.percent, 0) + "%")
    if (f.rpm !== null && f.rpm !== undefined)
      parts.push(Commons.I18n.formatNumber(f.rpm, 0) + " rpm")
    if (f.policyName) parts.push(f.policyName)
    return parts.join(" · ")
  }

  function modeText() {
    if (!root.st) return ""
    if (root.curveActive) {
      var pct = root.manual.curvePct
      return "curve, holding " + (pct !== null && pct !== undefined ? pct + "%" : "")
    }
    if (root.manualActive) {
      var fans = root.manual.fans || {}
      var values = Object.keys(fans).map(function(k) { return fans[k] })
      var same = values.length > 0 && values.every(function(v) { return v === values[0] })
      return "manual" + (same ? " " + values[0] + "%" : "") + ", auto in " + root.countdownText
    }
    var anyManual = (root.st.fans || []).some(function(f) { return f.policyName === "manual" })
    return anyManual ? "driver auto pending" : "driver auto"
  }

  function curveText() {
    var m = root.manual
    if (!m || !m.curveBands || m.curveBands.length === 0)
      return "40C:55  50C:65  58C:75  64C:85  70C:95  hotter:100"
    var parts = m.curveBands.map(function(b) { return b[0] + "C:" + b[1] })
    parts.push("hotter:100")
    return parts.join("  ")
  }

  property string countdownText: ""

  Timer {
    id: countdownTimer
    interval: 1000
    running: root.panelOpen && root.visible && root.writeActive
    repeat: true
    triggeredOnStart: true
    onTriggered: {
      if (!root.manual || root.manual.leaseEndsAt === undefined) {
        root.countdownText = ""
        return
      }
      var left = Math.max(0, Math.round((root.manual.leaseEndsAt - Date.now()) / 1000))
      var m = Math.floor(left / 60)
      var s = left % 60
      root.countdownText = m + ":" + (s < 10 ? "0" : "") + s
    }
  }

  Timer {
    id: pollTimer
    interval: 2000
    running: root.panelOpen && root.visible && root.toolInstalled
    repeat: true
    onTriggered: root.pollNow()
  }

  FileView {
    path: root.toolPath
    printErrors: false
    onLoaded: root.toolInstalled = true
    onLoadFailed: root.toolInstalled = false
  }

  Process {
    id: statusProc

    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        try {
          var parsed = JSON.parse(text)
          if (parsed.error) {
            root.statusError = parsed.detail || parsed.error
            root.st = null
          } else {
            root.statusError = ""
            root.st = parsed
          }
        } catch (e) {
          root.statusError = "unreadable status output"
          root.st = null
        }
      }
    }
    onExited: function(exitCode) {
      if (exitCode !== 0 && root.st === null && root.statusError === "")
        root.statusError = "status failed"
    }
  }

  Process {
    id: actionProc

    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        var outcome = null
        try { outcome = JSON.parse(text) } catch (e) { outcome = null }
        if (outcome && outcome.error) {
          root.actionError = outcome.detail || outcome.error
        } else if (outcome && outcome.ok) {
          root.actionError = ""
        }
      }
    }
    onExited: function(exitCode) {
      if (exitCode !== 0 && root.actionError === "")
        root.actionError = root.actionLabel + " failed"
      // Re-read right away so mode, duty and policy come from the helper,
      // not from what the panel just sent.
      root.pollNow()
    }
  }

  Column {
    id: contentCol
    width: root.width
    spacing: Style.space(6)

    PanelSectionHeader {
      text: "RTX 3090 fans"
    }

    // Unavailable: helper not deployed. Reads and writes both need it.
    Text {
      visible: !root.toolInstalled
      width: parent.width
      textFormat: Text.PlainText
      text: "RTX fan control unavailable"
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      font.italic: true
    }

    // Device identity: the exact model and UUID pin the helper selected,
    // so what is controlled here is never another card.
    Text {
      visible: root.toolInstalled && root.st !== null
      width: parent.width
      textFormat: Text.PlainText
      text: root.st
        ? (root.st.gpu.name + "   " + root.st.gpu.uuid.slice(0, 20) + "   "
           + Commons.I18n.formatNumber(root.st.tempC, 0) + "C")
        : ""
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }

    Text {
      visible: root.toolInstalled && root.st !== null && root.statusError === ""
      width: parent.width
      textFormat: Text.PlainText
      text: root.modeText()
      color: root.writeActive ? root.foreground : root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
    }

    // Other cards the helper saw and ignored, so the filter is visible.
    Text {
      readonly property var others: root.st
        ? (root.st.devicesSeen || []).filter(function(d) { return d.name !== root.st.gpu.name })
        : []
      visible: root.toolInstalled && root.st !== null && others.length > 0
      width: parent.width
      textFormat: Text.PlainText
      text: "ignoring: " + others.map(function(d) { return d.name }).join(", ")
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      font.italic: true
    }

    Item {
      visible: root.toolInstalled && root.st !== null
      width: parent.width
      height: autoButton.implicitHeight

      Button {
        id: autoButton
        anchors.left: parent.left
        anchors.verticalCenter: parent.verticalCenter
        text: "Auto"
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.setAuto()
      }

      Button {
        id: curveButton
        anchors.left: autoButton.right
        anchors.leftMargin: Style.space(8)
        anchors.verticalCenter: parent.verticalCenter
        text: "Curve"
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.setCurve()
      }

      Button {
        id: linkButton
        anchors.left: curveButton.right
        anchors.leftMargin: Style.space(8)
        anchors.verticalCenter: parent.verticalCenter
        text: root.linked ? "Unlink" : "Link"
        fontFamily: root.fontFamily
        fontSize: Style.font.caption
        onClicked: root.linked = !root.linked
      }

      Text {
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        text: root.writeActive ? "manual" : "auto"
        color: root.writeActive ? root.foreground : root.mutedColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
      }
    }

    // Curve readback: the original mod's bands and its hysteresis.
    Text {
      visible: root.curveActive
      width: parent.width
      textFormat: Text.PlainText
      text: root.curveText() + "   plus or minus " + (root.manual ? root.manual.curveHysteresisC : 2) + "C"
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      wrapMode: Text.WordWrap
    }

    // Linked: one slider for both fans. Only release applies.
    Item {
      visible: root.toolInstalled && root.st !== null && root.linked
      width: parent.width
      height: Style.space(22)

      PanelSlider {
        id: linkedSlider
        anchors.left: parent.left
        anchors.right: linkedReadback.left
        anchors.rightMargin: Style.space(8)
        anchors.verticalCenter: parent.verticalCenter
        bar: root.bar
        minimum: root.fanRange.min
        maximum: root.fanRange.max
        step: 1
        integer: true
        value: root.thumbPercent(null)
        onReleased: function(v) { root.setManualPercent(null, v) }
      }

      Text {
        id: linkedReadback
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        textFormat: Text.PlainText
        text: root.fanReadback(0) === root.fanReadback(1)
          ? root.fanReadback(0) : root.fanReadback(0) + " / " + root.fanReadback(1)
        color: root.mutedColor
        font.family: root.fontFamily
        font.pixelSize: Style.font.caption
      }
    }

    // Split: one slider per fan.
    Repeater {
      model: root.toolInstalled && root.st !== null && !root.linked ? (root.st.fans || []) : []

      Item {
        id: splitRow
        required property var modelData
        readonly property int fanId: modelData.fan
        width: parent ? parent.width : 0
        height: Style.space(22)

        Text {
          id: splitLabel
          anchors.left: parent.left
          anchors.verticalCenter: parent.verticalCenter
          width: Style.space(38)
          textFormat: Text.PlainText
          text: "Fan " + splitRow.fanId
          color: root.mutedColor
          font.family: root.fontFamily
          font.pixelSize: Style.font.caption
        }

        PanelSlider {
          id: splitSlider
          anchors.left: splitLabel.right
          anchors.leftMargin: Style.space(6)
          anchors.right: splitReadback.left
          anchors.rightMargin: Style.space(8)
          anchors.verticalCenter: parent.verticalCenter
          bar: root.bar
          minimum: root.fanRange.min
          maximum: root.fanRange.max
          step: 1
          integer: true
          value: root.thumbPercent(splitRow.fanId)
          onReleased: function(v) { root.setManualPercent(splitRow.fanId, v) }
        }

        Text {
          id: splitReadback
          anchors.right: parent.right
          anchors.verticalCenter: parent.verticalCenter
          textFormat: Text.PlainText
          text: root.fanReadback(splitRow.fanId)
          color: root.mutedColor
          font.family: root.fontFamily
          font.pixelSize: Style.font.caption
        }
      }
    }

    // Why the driver took over, when it did.
    Text {
      visible: root.st !== null && root.st.lastRevert !== undefined
      width: parent.width
      textFormat: Text.PlainText
      text: root.st && root.st.lastRevert
        ? "driver auto restored (" + root.st.lastRevert.reason + ")"
        : ""
      color: root.mutedColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      font.italic: true
    }

    // Errors surface here: refusals from the helper, failed writes, or a
    // status read that could not happen.
    Text {
      visible: root.actionError !== "" || root.statusError !== ""
      width: parent.width
      textFormat: Text.PlainText
      text: root.actionError || root.statusError
      color: root.errorColor
      font.family: root.fontFamily
      font.pixelSize: Style.font.caption
      wrapMode: Text.WordWrap
    }
  }
}
