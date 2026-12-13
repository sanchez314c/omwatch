// omwatch TempModel.js — parsing and state logic for the temp sampler's
// newer sources, kept out of Model.js so the uBTEMP-ported core stays as is.
//
// Three additions to the merged reading, all side-effect free so the node
// test suite can drive them with fixtures of the real shapes:
//
//   Tesla K80 pair — read from the CSV cache the GPU sampler's helper
//            already refreshes (~/.local/bin/omwatch-k80 →
//            /run/user/1000/omwatch-k80.cache). The temp widget never
//            launches the helper itself: no sudo spawn, no second poller.
//            The first line of the raw text is the cache's mtime as epoch
//            seconds; a cache older than K80_STALE_SECS means nothing is
//            refreshing it (GPU widget hidden, stack down) and its values
//            must not be shown as current.
//   Drives — the root helper ~/.local/bin/omwatch-drive-temps emits a JSON
//            array of {id, name, temp} (Celsius) for the SATA and
//            Areca-passthrough disks. Anything without a real temperature
//            is absent from the array and from the group: no invented
//            values, no placeholders.
//   Backoff — every source counts its own failures and drops from the
//            merge after three; the retry clock then doubles per
//            consecutive drop instead of hammering a dead source every
//            sweep. nextBackoffSweeps() is the shared curve.

var K80_STALE_SECS = 30 // GPU sampler polls every 10 s; three missed polls = stale
var DRIVE_TIMEOUT_MS = 25000 // thirteen smartctl runs can take a few seconds

// Mirror of Model.js CHIP_TYPE_ORDER: the merged list sorts by display
// type, then chip, no matter which sources landed.
var GROUP_TYPE_ORDER = ["cpu", "gpu", "raid", "board", "nvme", "disk", "other"]

function groupComparator(a, b) {
  var ta = GROUP_TYPE_ORDER.indexOf(a.type)
  var tb = GROUP_TYPE_ORDER.indexOf(b.type)
  if (ta !== tb) return ta - tb
  return a.chip < b.chip ? -1 : a.chip > b.chip ? 1 : 0
}

// Parse a possibly missing field ("", "N/A", garbage → null).
function optionalNumber(value) {
  if (value === undefined || value === null) return null
  var s = String(value).replace(/^\s+|\s+$/g, "")
  if (s === "") return null
  var n = parseFloat(s)
  return isFinite(n) ? n : null
}

// ------------------------------------------------------------- Tesla K80

// The helper's cached CSV (same query as the GPU widget) plus the cache's
// mtime on line one:
//   1734123456
//   0, Tesla K80, 0, 5787, 11441, 52, 58.27
//   1, Tesla K80, 0, 5010, 11441, 46, 70.84
//
// → one "gpu" group with both dies ("GPU 0"/"GPU 1", from the index field)
// and no fan rows (the cache query carries no fan speed). `now` is the
// caller's Date.now() in ms, passed in so tests can freeze the clock.
// Returns null when the cache is missing, unreadable, stale, or carries no
// usable temperature — the group then simply stays out of the merge.
function parseK80CacheCsv(raw, now) {
  var lines = String(raw || "").split("\n")
  var mtime = optionalNumber(lines.shift())
  if (mtime === null) return null
  var ageSecs = (now / 1000) - mtime
  if (ageSecs < -5 || ageSecs > K80_STALE_SECS) return null

  var entries = []
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\s+|\s+$/g, "")
    if (line === "") continue
    var parts = line.split(",")
    if (parts.length < 6) continue
    var temp = optionalNumber(parts[5])
    if (temp === null || temp < -50 || temp > 150) continue
    var index = optionalNumber(parts[0])
    var label = index !== null && index >= 0
      ? "GPU " + index
      : "GPU " + entries.length
    entries.push({ label: label, temp: temp })
  }

  if (entries.length === 0) return null
  return {
    chip: "Tesla K80",
    adapter: "legacy 470 stack",
    type: "gpu",
    entries: entries,
    fans: []
  }
}

// ----------------------------------------------------------------- drives

// The helper's JSON array of {id, name, temp} → one "disk" group. id is the
// kernel device ("sda"), name the drive's model string. Rows with no usable
// temperature are already gone by the time the helper printed them, and any
// that slip through a hand edit are dropped here too: temp must parse as a
// finite number inside -50..150. Drives sharing a model string (a matched
// set) get "sdc WUH721414ALE604"-style labels so panel lookups stay unique;
// a repeated id is a helper bug and keeps only its first row. Empty or
// invalid input returns null — no drives is a source that answered with
// nothing, not a group to show.
function parseDriveTempsJson(raw) {
  var data
  try {
    data = JSON.parse(String(raw || ""))
  } catch (e) {
    return null
  }
  if (!Array.isArray(data)) return null

  var rows = []
  var seenIds = {}
  for (var i = 0; i < data.length; i++) {
    var item = data[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    var id = ""
    if (typeof item.id === "string") id = item.id.replace(/^\s+|\s+$/g, "")
    else if (typeof item.id === "number" && isFinite(item.id)) id = String(item.id)
    if (id === "") continue
    if (seenIds.hasOwnProperty(id)) continue
    var temp = optionalNumber(item.temp)
    if (temp === null || temp < -50 || temp > 150) continue
    var name = typeof item.name === "string" ? item.name.replace(/^\s+|\s+$/g, "") : ""
    if (name === "") name = id
    seenIds[id] = true
    rows.push({ id: id, name: name, temp: temp })
  }

  if (rows.length === 0) return null

  // Labels must be unique per group: the panel resolves a row by
  // (chip, label), and two identical model names would both read as the
  // first drive. A model name shared by several drives gets the device id
  // prefixed; unique names stand alone.
  var counts = {}
  for (var j = 0; j < rows.length; j++) {
    counts[rows[j].name] = (counts[rows[j].name] || 0) + 1
  }
  var entries = []
  for (var k = 0; k < rows.length; k++) {
    var row = rows[k]
    var label = counts[row.name] > 1 ? row.id + " " + row.name : row.name
    entries.push({ label: label, temp: row.temp })
  }
  entries.sort(function(a, b) { return a.label < b.label ? -1 : a.label > b.label ? 1 : 0 })

  return {
    chip: "Drives (SATA + Areca)",
    adapter: "smartctl",
    type: "disk",
    entries: entries,
    fans: []
  }
}

// ---------------------------------------------------------------- merging

// The temp sampler's whole merge: sensors chips, the NVIDIA group, the
// Areca controller, the K80 pair and the drives, with null (failed or
// not-yet-read) sources simply absent. Sorted by the shared type order so
// the panel lists cpu → gpu → raid → board → nvme → disk → other no matter
// which sources are up.
function mergeTempGroups(sensorsGroups, nvidiaGroup, arecaGroup, k80Group, driveGroup) {
  var merged = Array.isArray(sensorsGroups) ? sensorsGroups.slice() : []
  if (nvidiaGroup) merged.push(nvidiaGroup)
  if (arecaGroup) merged.push(arecaGroup)
  if (k80Group) merged.push(k80Group)
  if (driveGroup) merged.push(driveGroup)
  merged.sort(groupComparator)
  return merged
}

// ---------------------------------------------------------------- backoff

// Sweeps a source waits after its next consecutive drop. Doubling from 30
// sweeps (~1 min at 2 s) capped at 600 (~20 min): a dead source is retried
// rarely enough to stay quiet, but never written off — a stack that comes
// back is picked up on the next tick of the clock.
function nextBackoffSweeps(drops) {
  var n = Math.max(1, Math.floor(drops || 1))
  var sweeps = 30
  for (var i = 1; i < n; i++) {
    sweeps *= 2
    if (sweeps >= 600) return 600
  }
  return sweeps
}

if (typeof module !== "undefined") {
  module.exports = {
    K80_STALE_SECS: K80_STALE_SECS,
    DRIVE_TIMEOUT_MS: DRIVE_TIMEOUT_MS,
    GROUP_TYPE_ORDER: GROUP_TYPE_ORDER,
    optionalNumber: optionalNumber,
    parseK80CacheCsv: parseK80CacheCsv,
    parseDriveTempsJson: parseDriveTempsJson,
    mergeTempGroups: mergeTempGroups,
    nextBackoffSweeps: nextBackoffSweeps
  }
}
