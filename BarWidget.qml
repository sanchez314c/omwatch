import QtQuick
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

// omwatch's bar pill: one metric per instance (settings.metric), read from
// the shared samplers through Panel.qml. The panel owns the data bindings
// and the label, exactly as the weather widget's does, so this file is only
// the button and the panel's lifecycle plumbing.
//
//   left    — open the detail panel
//   middle  — resample now
//   right   — open a system monitor (btop)
BarWidget {
  id: root
  moduleName: "heathen.omwatch"

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  readonly property string metric: panelLoader.item ? panelLoader.item.metric : "cpu"

  function injectPanel() {
    var target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
  }

  function togglePanel() {
    if (panelLoader.item && panelLoader.item.toggle) panelLoader.item.toggle()
  }

  function refresh() {
    if (panelLoader.item && panelLoader.item.refresh) panelLoader.item.refresh()
  }

  // Shape contract for shell.summon/hide/toggle routing (Bar.findPanelWidget
  // requires open/close/opened on the bar-widget root).
  readonly property bool opened: panelLoader.item ? panelLoader.item.opened === true : false

  function open() {
    if (panelLoader.item && panelLoader.item.open) panelLoader.item.open()
  }

  function close() {
    if (panelLoader.item && panelLoader.item.close) panelLoader.item.close()
  }

  // Forwarded so this widget can stand in for the panel as the bar's popout
  // identity: Bar.requestPopout prefers closeForPopoutSwitch over close.
  readonly property bool popoutSwitchClosing: panelLoader.item
    ? panelLoader.item.popoutSwitchClosing === true : false

  function closeForPopoutSwitch() {
    if (panelLoader.item) panelLoader.item.closeForPopoutSwitch()
  }

  // The omwatch pill fills a text slot like the clock does, so the panel dot
  // under it takes the label's width; on a vertical bar it is one icon line.
  readonly property real openPanelIndicatorWidth: button.labelWidth
  readonly property real openPanelIndicatorHeight: Math.max(Style.space(10), Math.round(Style.bar.iconSlot * 0.55))

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onBarChanged: injectPanel()
  onSettingsChanged: injectPanel()

  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    visible: false
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar

    // A label to read, like the clock's: the current reading, colored by its
    // threshold state. On a vertical bar it collapses to the metric's glyph.
    text: root.vertical ? "" : (panelLoader.item ? panelLoader.item.label : "")
    labelVisible: !root.vertical
    hasVisualContent: root.vertical || text !== ""
    fixedHeight: root.vertical ? Style.bar.iconSlot : -1
    // The reading carries the threshold state: theme text color normally,
    // easing toward the theme error color at warning and taking it at
    // critical.
    foreground: panelLoader.item
      ? panelLoader.item.labelColor
      : (root.bar ? root.bar.foreground : Commons.Color.foreground)
    tooltipText: panelLoader.item ? panelLoader.item.tooltip : ""
    // The value is a reading, not a control: pressing it never shrinks it.
    pressFeedbackButtons: Qt.NoButton

    onPressed: function(b) {
      if (!root.bar) return
      if (b === Qt.RightButton) root.bar.run("omarchy-launch-or-focus-tui btop")
      else if (b === Qt.MiddleButton) root.refresh()
      else root.togglePanel()
    }

    // Vertical bars give text widgets an icon-sized slot; the metric's glyph
    // stands in for the label there.
    OpticalGlyph {
      visible: root.vertical
      anchors.centerIn: parent
      text: Model.metricGlyph(root.metric)
      fontFamily: button.fontFamily
      fontSize: Style.bar.iconFont
      paintedSize: Style.bar.iconSize
      color: button.foreground
    }
  }
}
