// omwatch TempTabs.js tests — plain node asserts, no framework:
//
//   node test/tempTabs.test.js
//
// Drives the temp panel's UI-side structure logic with fixtures of the
// shapes the samplers publish: lm_sensors chip entries (the CPU chip's
// alphabetical core trap), the pwmN_enable modes this box's drivers use,
// and the fan channels as fan-names.json names them on omarchy-hack.

const assert = require("node:assert/strict")
const T = require("../TempTabs.js")

let passed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    passed++
  } catch (error) {
    failures.push({ name, error })
  }
}

// ------------------------------------------------------------ fixtures

// The coretemp chip's entries in `sensors -j` order: package first, then
// cores. Alphabetical sorting breaks the cores (Core 0, 1, 10, 11, 12, 13,
// 2, ...); the natural sort must not.
const CPU_ENTRIES = [
  { label: "Package id 0", temp: 47 },
  { label: "Core 0", temp: 38 },
  { label: "Core 1", temp: 38 },
  { label: "Core 2", temp: 37 },
  { label: "Core 3", temp: 38 },
  { label: "Core 4", temp: 39 },
  { label: "Core 5", temp: 41 },
  { label: "Core 6", temp: 40 },
  { label: "Core 7", temp: 39 },
  { label: "Core 8", temp: 41 },
  { label: "Core 9", temp: 42 },
  { label: "Core 10", temp: 47 },
  { label: "Core 11", temp: 40 },
  { label: "Core 12", temp: 39 },
  { label: "Core 13", temp: 43 }
]

// The NVMe driver names its features "Sensor N" — raw index rows.
const NVME_ENTRIES = [
  { label: "Composite", temp: 37.85 },
  { label: "Sensor 1", temp: 37.85 },
  { label: "Sensor 2", temp: 40.85 },
  { label: "Sensor 8", temp: 37.85 }
]

// The fan channels as this box really exposes them (chips + fan-names.json
// titles), in chip/fan-number order — the order the frozen structure list
// produces.
const BOX_FANS = [
  { chip: "it8686_2005080b-isa-0a40", label: "fan1", title: "CPU cooler (other)", named: true, controllable: true, rpm: 1386 },
  { chip: "it8686_2005080b-isa-0a40", label: "fan2", title: "Crucial 1TB NVMe", named: true, controllable: true, rpm: 8132 },
  { chip: "it8686_2005080b-isa-0a40", label: "fan3", title: "Case hub (rear RPM + 3 front)", named: true, controllable: true, rpm: 1252 },
  { chip: "it8686_2005080b-isa-0a40", label: "fan4", title: "Fan 4", named: false, controllable: true, rpm: 0 },
  { chip: "it8686_2005080b-isa-0a40", label: "fan5", title: "CPU cooler (rear)", named: true, controllable: true, rpm: 1394 },
  { chip: "it8792_2005080b-isa-0a60", label: "fan1", title: "Tesla K80 Nidec", named: true, controllable: true, rpm: 14361 },
  { chip: "it8792_2005080b-isa-0a60", label: "fan2", title: "Fan 2", named: false, controllable: true, rpm: 0 },
  { chip: "it8792_2005080b-isa-0a60", label: "fan3", title: "Fan 3", named: false, controllable: true, rpm: 0 },
  { chip: "amdgpu-pci-6500", label: "fan1", title: "RX 580 fan", named: true, controllable: true, rpm: 960 },
  { chip: "Areca ARC-1882", label: "Controller fan", title: "Controller fan", named: false, controllable: false, rpm: 7421 },
  { chip: "NVIDIA", label: "Fan", title: "Fan", named: false, controllable: false, rpm: null }
]

// --------------------------------------------------------- natural sort

test("naturalCompare orders cores numerically", () => {
  assert.ok(T.naturalCompare("Core 2", "Core 10") < 0)
  assert.ok(T.naturalCompare("Core 10", "Core 9") > 0)
  assert.ok(T.naturalCompare("Core 0", "Core 13") < 0)
})

test("naturalCompare ties are stable and deterministic", () => {
  assert.equal(T.naturalCompare("Core 3", "Core 3"), 0)
  assert.ok(T.naturalCompare("Core 03", "Core 3") > 0) // equal numerically, longer run second
  assert.ok(T.naturalCompare("Core", "Core 1") < 0)
})

test("naturalCompare compares text as text", () => {
  assert.ok(T.naturalCompare("Composite", "edge") < 0)
  // Case-sensitive, matching the repo's existing entry comparator: "P" < "e".
  assert.ok(T.naturalCompare("Package id 0", "edge") < 0)
})

test("sortEntries gives natural core order with package first", () => {
  const out = T.sortEntries(CPU_ENTRIES).map(function(e) { return e.label })
  assert.equal(out[0], "Package id 0")
  assert.deepEqual(out.slice(1), [
    "Core 0", "Core 1", "Core 2", "Core 3", "Core 4", "Core 5", "Core 6",
    "Core 7", "Core 8", "Core 9", "Core 10", "Core 11", "Core 12", "Core 13"
  ])
})

test("sortEntries does not mutate the input", () => {
  const before = CPU_ENTRIES.map(function(e) { return e.label })
  T.sortEntries(CPU_ENTRIES)
  assert.deepEqual(CPU_ENTRIES.map(function(e) { return e.label }), before)
})

// ------------------------------------------------------------ technical

test("isTechnicalLabel flags raw index rows only", () => {
  assert.equal(T.isTechnicalLabel("temp1"), true)
  assert.equal(T.isTechnicalLabel("temp5"), true)
  assert.equal(T.isTechnicalLabel("Temperature 3"), true)
  assert.equal(T.isTechnicalLabel("Sensor 1"), true)
  assert.equal(T.isTechnicalLabel("Sensor 8"), true)
  assert.equal(T.isTechnicalLabel("Package id 0"), false)
  assert.equal(T.isTechnicalLabel("Core 10"), false)
  assert.equal(T.isTechnicalLabel("Composite"), false)
  assert.equal(T.isTechnicalLabel("edge"), false)
  assert.equal(T.isTechnicalLabel("CPU Temperature"), false)
  assert.equal(T.isTechnicalLabel("GPU"), false)
  assert.equal(T.isTechnicalLabel(""), false)
  assert.equal(T.isTechnicalLabel(null), false)
})

test("friendly/technical split matches the NVMe chip shape", () => {
  const friendly = T.sortEntries(NVME_ENTRIES.filter(function(e) { return !T.isTechnicalLabel(e.label) }))
  const technical = T.sortEntries(NVME_ENTRIES.filter(function(e) { return T.isTechnicalLabel(e.label) }))
  assert.deepEqual(friendly.map(function(e) { return e.label }), ["Composite"])
  assert.deepEqual(technical.map(function(e) { return e.label }), ["Sensor 1", "Sensor 2", "Sensor 8"])
})

// ---------------------------------------------------------------- modes

test("modeText reads pwm_enable accurately", () => {
  assert.equal(T.modeText(0), "Full speed")
  assert.equal(T.modeText(1), "Manual")
  assert.equal(T.modeText(2), "Auto")
  assert.equal(T.modeText(4), "Mode 4")
  assert.equal(T.modeText(null), "—")
  assert.equal(T.modeText(undefined), "—")
  assert.equal(T.modeText("2"), "Auto") // sensors -j delivers strings
})

// ------------------------------------------------------- device grouping

test("groupKey strips the parenthetical qualifier", () => {
  assert.equal(T.groupKey("CPU cooler (other)"), "CPU cooler")
  assert.equal(T.groupKey("CPU cooler (rear)"), "CPU cooler")
  assert.equal(T.groupKey("Case hub (rear RPM + 3 front)"), "Case hub")
  assert.equal(T.groupKey("Crucial 1TB NVMe"), "Crucial 1TB NVMe")
  assert.equal(T.groupKey("(weird)"), "(weird)")
  assert.equal(T.groupKey(""), "")
  assert.equal(T.groupKey(null), "")
})

test("fanDeviceGroups groups the box's channels by device, canonical order", () => {
  const groups = T.fanDeviceGroups(BOX_FANS, T.CANONICAL_GROUP_ORDER)
  const keys = groups.map(function(g) { return g.key })
  assert.deepEqual(keys, [
    "CPU cooler",          // fan1 + fan5 share the base name
    "Case hub",            // rear tach + three front fans behind one channel
    "Crucial 1TB NVMe",
    "Tesla K80 Nidec",
    "Controller fan",      // Areca: read-only stays even though unnamed
    "RX 580 fan",
    "__unmapped__"         // fan4, Fan 2, Fan 3 — collapsed bucket last
  ])
})

test("fanDeviceGroups keeps both CPU cooler channels in one section", () => {
  const groups = T.fanDeviceGroups(BOX_FANS, T.CANONICAL_GROUP_ORDER)
  const cpu = groups[0]
  assert.equal(cpu.title, "CPU cooler")
  assert.deepEqual(cpu.rows.map(function(r) { return r.label }), ["fan1", "fan5"])
})

test("fanDeviceGroups sinks only unnamed CONTROLLABLE channels to the bucket", () => {
  const groups = T.fanDeviceGroups(BOX_FANS, T.CANONICAL_GROUP_ORDER)
  const unmapped = groups[groups.length - 1]
  assert.equal(unmapped.key, "__unmapped__")
  assert.deepEqual(unmapped.rows.map(function(r) { return r.title }), ["Fan 4", "Fan 2", "Fan 3"])
  // The Areca controller fan is unnamed but read-only: never in the bucket.
  const areca = groups.find(function(g) { return g.key === "Controller fan" })
  assert.equal(areca.rows.length, 1)
  assert.equal(areca.rows[0].chip, "Areca ARC-1882")
  assert.equal(areca.rows[0].controllable, false)
})

test("fanDeviceGroups never returns the NVIDIA aggregate fan", () => {
  const groups = T.fanDeviceGroups(BOX_FANS, T.CANONICAL_GROUP_ORDER)
  for (const g of groups)
    for (const r of g.rows)
      assert.notEqual(r.chip, "NVIDIA")
  const all = JSON.stringify(groups)
  assert.ok(!all.includes('"Fan"'), "the aggregate percent fan must stay out of the groups")
})

test("fanDeviceGroups falls back to appearance order for unknown names", () => {
  const renamed = BOX_FANS.map(function(f) {
    if (f.label === "fan1" && f.chip.startsWith("it8686")) return { chip: f.chip, label: f.label, title: "Heatsink blower", named: true, controllable: true }
    if (f.label === "fan5") return { chip: f.chip, label: f.label, title: "Heatsink blower", named: true, controllable: true }
    return f
  })
  const groups = T.fanDeviceGroups(renamed, T.CANONICAL_GROUP_ORDER)
  // Both channels now share the unknown base "Heatsink blower", so they
  // group together — but canonical-ranked sections still come first, and
  // the unknown section slots in after them, ahead of the bucket.
  assert.deepEqual(groups.map(function(g) { return g.key }), [
    "Case hub",
    "Crucial 1TB NVMe",
    "Tesla K80 Nidec",
    "Controller fan",
    "RX 580 fan",
    "Heatsink blower",
    "__unmapped__"
  ])
  const blower = groups.find(function(g) { return g.key === "Heatsink blower" })
  assert.deepEqual(blower.rows.map(function(r) { return r.label }), ["fan1", "fan5"])
})

test("fanDeviceGroups handles empty and degenerate input", () => {
  assert.deepEqual(T.fanDeviceGroups([], T.CANONICAL_GROUP_ORDER), [])
  assert.deepEqual(T.fanDeviceGroups(null, T.CANONICAL_GROUP_ORDER), [])
  const onlyNvidia = [{ chip: "NVIDIA", label: "Fan", title: "Fan", named: false, controllable: false }]
  assert.deepEqual(T.fanDeviceGroups(onlyNvidia, []), [])
})

// ----------------------------------------------------------------- report

for (const f of failures) {
  console.error("FAIL: " + f.name)
  console.error("  " + (f.error && f.error.message))
}
console.log(passed + " passed, " + failures.length + " failed")
process.exit(failures.length > 0 ? 1 : 0)
