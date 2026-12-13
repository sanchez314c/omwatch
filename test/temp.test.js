// omwatch TempModel.js tests — plain node asserts, no framework:
//
//   node test/temp.test.js
//
// Every parser runs against fixtures of the real shapes: the K80 cache as
// omwatch-k80 leaves it in /run/user/1000 (mtime line + the two dies'
// CSV), and omwatch-drive-temps' JSON array for the SATA + Areca
// passthrough disks — plus the edge cases each source is known for
// (stale caches, standby drives that report nothing, a matched set of
// drives sharing one model string).

const assert = require("node:assert/strict")
const T = require("../TempModel.js")
const M = require("../Model.js")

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

// A real cache as the helper leaves it: stat's mtime on line one, then
// the same CSV the stock nvidia-smi sampler reads (both dies idle).
const K80_CACHE_FRESH =
  "1734123456\n" +
  "0, Tesla K80, 0, 5787, 11441, 52, 58.27\n" +
  "1, Tesla K80, 0, 5010, 11441, 46, 70.84\n"
const K80_NOW = 1734123456000 + 3000 // read 3 s after the cache landed

// The helper's array for this box: two SATA SSDs sharing one model string
// and the Areca passthrough pool behind them.
const DRIVES_JSON = JSON.stringify([
  { id: "sda", name: "Samsung SSD 870 QVO 1TB", temp: 30 },
  { id: "sdb", name: "Samsung SSD 870 QVO 1TB", temp: 31 },
  { id: "sdc", name: "WUH721414ALE604", temp: 30 },
  { id: "sdj", name: "HUS728T8TALE6L4", temp: 29 }
])

// ------------------------------------------------------- K80 cache CSV

test("k80: fresh cache parses both dies into one gpu group", () => {
  const g = T.parseK80CacheCsv(K80_CACHE_FRESH, K80_NOW)
  assert.ok(g, "group expected")
  assert.equal(g.chip, "Tesla K80")
  assert.equal(g.adapter, "legacy 470 stack")
  assert.equal(g.type, "gpu")
  assert.deepEqual(g.fans, [])
  assert.equal(g.entries.length, 2)
  assert.deepEqual(g.entries, [
    { label: "GPU 0", temp: 52 },
    { label: "GPU 1", temp: 46 }
  ])
})

test("k80: stale cache (older than K80_STALE_SECS) is refused", () => {
  const staleNow = 1734123456000 + (T.K80_STALE_SECS + 1) * 1000
  assert.equal(T.parseK80CacheCsv(K80_CACHE_FRESH, staleNow), null)
})

test("k80: cache inside the stale window still parses", () => {
  const edgeNow = 1734123456000 + T.K80_STALE_SECS * 1000
  assert.ok(T.parseK80CacheCsv(K80_CACHE_FRESH, edgeNow))
})

test("k80: no mtime line means no group, even with rows", () => {
  assert.equal(T.parseK80CacheCsv("0, Tesla K80, 0, 1, 2, 40, 50\n", K80_NOW), null)
  assert.equal(T.parseK80CacheCsv("", K80_NOW), null)
  assert.equal(T.parseK80CacheCsv("not-a-number\n1, x, 0, 0, 0, 40, 50\n", K80_NOW), null)
})

test("k80: rows with no usable temperature are dropped, not invented", () => {
  const raw =
    "1734123456\n" +
    "0, Tesla K80, 0, 1, 2, 250, 50\n" +   // out of range
    "1, Tesla K80, 0, 1, 2, [N/A], 50\n" + // unparseable
    "2, Tesla K80\n" +                     // too few fields
    "\n" +
    "3, Tesla K80, 0, 1, 2, 47, 60\n"
  const g = T.parseK80CacheCsv(raw, K80_NOW)
  assert.ok(g)
  assert.deepEqual(g.entries, [{ label: "GPU 3", temp: 47 }])
})

test("k80: a cache that only ever held garbage is null", () => {
  assert.equal(T.parseK80CacheCsv("1734123456\n", K80_NOW), null)
  assert.equal(T.parseK80CacheCsv("1734123456\ngarbage\n", K80_NOW), null)
})

// ------------------------------------------------------ drive temps

test("drives: the helper's array becomes one disk group", () => {
  const g = T.parseDriveTempsJson(DRIVES_JSON)
  assert.ok(g)
  assert.equal(g.chip, "Drives (SATA + Areca)")
  assert.equal(g.adapter, "smartctl")
  assert.equal(g.type, "disk")
  assert.deepEqual(g.fans, [])
  assert.equal(g.entries.length, 4)
})

test("drives: a shared model string gets id-prefixed labels, unique ones stand alone", () => {
  const g = T.parseDriveTempsJson(DRIVES_JSON)
  // Entries sort by label, and uppercase model strings sort before the
  // id-prefixed lowercase ones.
  const labels = g.entries.map(e => e.label)
  assert.deepEqual(labels, [
    "HUS728T8TALE6L4",
    "WUH721414ALE604",
    "sda Samsung SSD 870 QVO 1TB",
    "sdb Samsung SSD 870 QVO 1TB"
  ])
})

test("drives: rows without a real temperature are dropped", () => {
  const raw = JSON.stringify([
    { id: "sda", name: "A", temp: 30 },
    { id: "sdb", name: "B", temp: 999 },   // out of range
    { id: "sdc", name: "C" },              // missing
    { id: "sdd", name: "D", temp: "no" },  // not a number
    { id: "sde", name: "E", temp: null },  // null
    { name: "X", temp: 43 },               // no id at all
    { id: "", name: "G", temp: 41 },       // empty id
    "junk",                                // not an object
    null,
    { id: "sdh", name: "H", temp: 42 },
    { id: "sdi", temp: 44 }                // no name: falls back to the id
  ])
  const g = T.parseDriveTempsJson(raw)
  assert.ok(g)
  assert.deepEqual(g.entries, [
    { label: "A", temp: 30 },
    { label: "H", temp: 42 },
    { label: "sdi", temp: 44 }
  ])
})

test("drives: a missing name falls back to the id", () => {
  const g = T.parseDriveTempsJson(JSON.stringify([{ id: "sdz", temp: 33 }]))
  assert.ok(g)
  assert.deepEqual(g.entries, [{ label: "sdz", temp: 33 }])
})

test("drives: a repeated id keeps only its first row", () => {
  const g = T.parseDriveTempsJson(JSON.stringify([
    { id: "sda", name: "A", temp: 30 },
    { id: "sda", name: "A again", temp: 99 }
  ]))
  assert.ok(g)
  assert.deepEqual(g.entries, [{ label: "A", temp: 30 }])
})

test("drives: a numeric id is accepted", () => {
  const g = T.parseDriveTempsJson(JSON.stringify([{ id: 7, name: "Seven", temp: 33 }]))
  assert.ok(g)
  assert.deepEqual(g.entries, [{ label: "Seven", temp: 33 }])
})

test("drives: nothing usable is null — no empty group, no invented row", () => {
  assert.equal(T.parseDriveTempsJson("[]"), null)
  assert.equal(T.parseDriveTempsJson(""), null)
  assert.equal(T.parseDriveTempsJson("not json"), null)
  assert.equal(T.parseDriveTempsJson('{"id":"sda"}'), null) // object, not array
  assert.equal(T.parseDriveTempsJson(JSON.stringify([{ id: "sda", name: "A", temp: 999 }])), null)
})

// ---------------------------------------------------------- merging

// Small stand-in groups per source, one per display type.
const SENSORS_GROUPS = [
  { chip: "coretemp-isa-0000", adapter: "ISA", type: "cpu",
    entries: [{ label: "Package id 0", temp: 45 }], fans: [] },
  { chip: "nvme-pci-0800", adapter: "PCI", type: "nvme",
    entries: [{ label: "Composite", temp: 38 }], fans: [] }
]
const NVIDIA_GROUP = { chip: "NVIDIA", adapter: "NVIDIA", type: "gpu",
  entries: [{ label: "GPU", temp: 33 }], fans: [] }
const ARECA_GROUP = { chip: "Areca ARC-1882", adapter: "RAID controller", type: "raid",
  entries: [{ label: "CPU Temperature", temp: 76 }], fans: [] }
const K80_GROUP = T.parseK80CacheCsv(K80_CACHE_FRESH, K80_NOW)
const DRIVE_GROUP = T.parseDriveTempsJson(DRIVES_JSON)

test("merge: all five sources sort cpu → gpu → raid → nvme → disk", () => {
  const merged = T.mergeTempGroups(SENSORS_GROUPS, NVIDIA_GROUP, ARECA_GROUP, K80_GROUP, DRIVE_GROUP)
  assert.deepEqual(merged.map(g => g.type), ["cpu", "gpu", "gpu", "raid", "nvme", "disk"])
  // Within the gpu type the chips are alphabetical: the driver's cards
  // before the K80 pair.
  assert.deepEqual(merged.filter(g => g.type === "gpu").map(g => g.chip), ["NVIDIA", "Tesla K80"])
})

test("merge: null sources are simply absent", () => {
  const merged = T.mergeTempGroups(SENSORS_GROUPS, null, null, null, null)
  assert.deepEqual(merged, SENSORS_GROUPS)
  assert.deepEqual(T.mergeTempGroups(null, null, null, null, null), [])
})

test("merge: does not mutate the sensors array it was given", () => {
  const before = SENSORS_GROUPS.length
  T.mergeTempGroups(SENSORS_GROUPS, NVIDIA_GROUP, ARECA_GROUP, K80_GROUP, DRIVE_GROUP)
  assert.equal(SENSORS_GROUPS.length, before)
})

test("maxTemp: the K80 pair and the drives count toward the headline", () => {
  const merged = T.mergeTempGroups(SENSORS_GROUPS, NVIDIA_GROUP, ARECA_GROUP, K80_GROUP, DRIVE_GROUP)
  // Hottest reading in the fixture set is the Areca IOP at 76.
  assert.equal(M.maxTemp(merged), 76)
  const withoutAreca = T.mergeTempGroups(SENSORS_GROUPS, NVIDIA_GROUP, null, K80_GROUP, DRIVE_GROUP)
  assert.equal(M.maxTemp(withoutAreca), 52) // K80 die 0
  const onlyK80 = T.mergeTempGroups(null, null, null, K80_GROUP, null)
  assert.equal(M.maxTemp(onlyK80), 52)
})

// --------------------------------------------------------- backoff

test("backoff: doubles per consecutive drop and caps at 600 sweeps", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 10].map(T.nextBackoffSweeps),
    [30, 60, 120, 240, 480, 600, 600, 600]
  )
})

test("backoff: garbage input starts at the floor", () => {
  assert.equal(T.nextBackoffSweeps(0), 30)
  assert.equal(T.nextBackoffSweeps(-3), 30)
  assert.equal(T.nextBackoffSweeps(undefined), 30)
})

// ------------------------------------------------------------ report

for (const f of failures) {
  console.error("FAIL: " + f.name)
  console.error("      " + (f.error && f.error.message ? f.error.message : f.error))
}
console.log(passed + " passed, " + failures.length + " failed")
process.exit(failures.length === 0 ? 0 : 1)
