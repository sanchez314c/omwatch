// omwatch TempTabs.js — pure UI-side logic for the temperature panel's two
// bounded tabs ("Temperatures" and "Fan Control").
//
// Everything here is side-effect free so the node test suite can drive it
// with fixtures of the shapes the samplers publish (reading.groups entries
// and fans). Panel.qml resolves the live values per sweep; these helpers
// decide only structure: what sorts where, which rows are technical, what
// a pwm mode means, and how fan channels group into device sections.
//
//   naturalCompare / sortEntries — the natural core sort ("Core 2" before
//       "Core 10"), with the package sensor pinned first as the headline
//       reading of the CPU chip.
//   isTechnicalLabel — raw index-named rows ("temp3", "Sensor 2") that
//       collapse behind a disclosure instead of filling the chip section.
//   modeText — the accurate readback for pwmN_enable: 0 is full speed
//       (control disabled), 1 manual, 2 the driver/board curve; anything
//       else shows by number instead of masquerading as Auto.
//   groupKey / fanDeviceGroups — device-oriented fan grouping: channels
//       whose names share a base ("CPU cooler (other)" and "CPU cooler
//       (rear)") land in one section; known sections follow the canonical
//       device order (CPU, case hub, Crucial, K80 Nidec, Areca, RX 580);
//       the NVIDIA aggregate fan never appears (RtxFans.qml is the 3090's
//       only row); unnamed controllable channels sink into one collapsed
//       "Unmapped channels" bucket, while read-only fans stay in their
//       device section whatever their name.

// Device sections in the order the fan tab lists them, matched against the
// group's base name. Jay's names come from ~/.config/omwatch/fan-names.json;
// a renamed group falls back to first-appearance order and loses nothing.
var CANONICAL_GROUP_ORDER = [
  "CPU cooler",
  "Case hub",
  "Crucial 1TB NVMe",
  "Tesla K80 Nidec",
  "Controller fan",
  "RX 580 fan"
]

// Key of the collapsed bucket for channels with no user-assigned name.
var UNMAPPED_KEY = "__unmapped__"

// ---------------------------------------------------------------- sorting

// Split "Core 10" into ["Core ", "10"] so digit runs compare as numbers.
function naturalChunks(value) {
  var m = String(value === null || value === undefined ? "" : value).match(/\d+|\D+/g)
  return m === null ? [] : m
}

// Natural order: "Core 2" before "Core 10"; plain text compares as text.
// Equal-prefix names tie on chunk count (shorter first).
function naturalCompare(a, b) {
  var aa = naturalChunks(a)
  var bb = naturalChunks(b)
  var n = Math.min(aa.length, bb.length)
  for (var i = 0; i < n; i++) {
    var x = aa[i]
    var y = bb[i]
    var cmp
    if (/^\d/.test(x) && /^\d/.test(y)) {
      var xi = parseInt(x, 10)
      var yi = parseInt(y, 10)
      cmp = xi === yi ? (x.length - y.length) : (xi < yi ? -1 : 1)
    } else {
      cmp = x < y ? -1 : x > y ? 1 : 0
    }
    if (cmp !== 0) return cmp
  }
  return aa.length - bb.length
}

// Entries ({ label, temp, ... }) natural-sorted by label, package sensor
// first. Returns a new array; the caller's list is untouched.
function sortEntries(entries) {
  var list = Array.isArray(entries) ? entries.slice() : []
  list.sort(function(a, b) {
    var pa = /^package id \d+$/i.test(String(a && a.label)) ? 0 : 1
    var pb = /^package id \d+$/i.test(String(b && b.label)) ? 0 : 1
    if (pa !== pb) return pa - pb
    return naturalCompare(a && a.label, b && b.label)
  })
  return list
}

// -------------------------------------------------------------- technical

// Raw index-named rows: lm_sensors' "tempN" features and the NVMe driver's
// "Sensor N". Everything with a real name (Package id 0, Core 3, edge,
// Composite, the Areca's "CPU Temperature") stays visible in its section.
function isTechnicalLabel(label) {
  var s = String(label === null || label === undefined ? "" : label)
  return /^[Tt]emp(?:erature)?\s*\d+$/.test(s) || /^[Ss]ensor\s*\d+$/.test(s)
}

// ----------------------------------------------------------------- modes

// The accurate word for a pwmN_enable readback. 0 means control is
// disabled (the channel runs at full speed) — not Auto, which is what the
// old manual/auto binary mislabeled it; 2 is the driver or board curve.
// null (no readback yet) reads as an em dash.
function modeText(pwmEnable) {
  if (pwmEnable === null || pwmEnable === undefined) return "—"
  var v = Number(pwmEnable)
  if (!isFinite(v)) return "—"
  if (v === 0) return "Full speed"
  if (v === 1) return "Manual"
  if (v === 2) return "Auto"
  return "Mode " + v
}

// ------------------------------------------------------- device grouping

// A channel's section key: its name minus the parenthetical qualifier —
// "CPU cooler (other)" and "CPU cooler (rear)" share "CPU cooler"; "Case
// hub (rear RPM + 3 front)" collapses to "Case hub". A name that is all
// qualifier stays whole.
function groupKey(title) {
  var s = String(title === null || title === undefined ? "" : title)
  var base = s.replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+$/, "")
  return base !== "" ? base : s
}

// Fan channels → ordered device sections. Each input row carries the
// chip, its label, the resolved title (user name or generic), whether the
// name is the user's own, and whether the channel is controllable.
//
//   chip "NVIDIA" rows are dropped: the 3090 is RtxFans.qml's row, and the
//     aggregate percent fan must not appear twice.
//   Controllable channels with no user name are "unmapped": one collapsed
//     bucket after every device section, until they are traced and named.
//   Read-only channels (the Areca controller fan) keep their device
//     section whatever their name — they cannot be driven, so a missing
//     name means nothing.
//
// Returns [{ key, title, rows }] with the bucket, when non-empty, last.
function fanDeviceGroups(fans, canonicalOrder) {
  var list = Array.isArray(fans) ? fans : []
  var canonical = Array.isArray(canonicalOrder) ? canonicalOrder : []
  var rank = {}
  for (var c = 0; c < canonical.length; c++) rank[canonical[c]] = c

  var groups = []
  var byKey = {}
  var appearance = {}
  for (var i = 0; i < list.length; i++) {
    var fan = list[i]
    if (!fan || fan.chip === "NVIDIA") continue
    var key = groupKey(fan.title)
    if (!byKey[key]) {
      appearance[key] = groups.length
      byKey[key] = { key: key, title: key, rows: [] }
      groups.push(byKey[key])
    }
    byKey[key].rows.push(fan)
  }

  // Canonical order first; sections the canonical list does not know keep
  // first-appearance order after them.
  groups.sort(function(a, b) {
    var ra = rank.hasOwnProperty(a.key) ? rank[a.key] : canonical.length
    var rb = rank.hasOwnProperty(b.key) ? rank[b.key] : canonical.length
    if (ra !== rb) return ra - rb
    return appearance[a.key] - appearance[b.key]
  })

  // Sink the unmapped channels; drop sections left empty by it.
  var named = []
  var unmapped = null
  for (var g = 0; g < groups.length; g++) {
    var group = groups[g]
    var kept = []
    for (var r = 0; r < group.rows.length; r++) {
      var row = group.rows[r]
      if (row.named === true || row.controllable !== true) {
        kept.push(row)
      } else {
        if (unmapped === null)
          unmapped = { key: UNMAPPED_KEY, title: "Unmapped channels", rows: [] }
        unmapped.rows.push(row)
      }
    }
    if (kept.length > 0) {
      group.rows = kept
      named.push(group)
    }
  }
  if (unmapped !== null) named.push(unmapped)
  return named
}

if (typeof module !== "undefined") {
  module.exports = {
    CANONICAL_GROUP_ORDER: CANONICAL_GROUP_ORDER,
    UNMAPPED_KEY: UNMAPPED_KEY,
    naturalChunks: naturalChunks,
    naturalCompare: naturalCompare,
    sortEntries: sortEntries,
    isTechnicalLabel: isTechnicalLabel,
    modeText: modeText,
    groupKey: groupKey,
    fanDeviceGroups: fanDeviceGroups
  }
}
