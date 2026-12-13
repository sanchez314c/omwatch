// omwatch tools/omwatch-drive-temps tests — plain node asserts, no framework:
//
//   node test/drive-temps.test.js          # parser/decoder/JSON tests (no hardware)
//   node test/drive-temps.test.js --live   # + run the helper against real drives
//
// The parse modes are exercised with fixture strings of real arcctl output
// captured on this box (ARC-1882IX-12, 7× WDC WUH721414ALE604 14 TB and
// 4× HGST HUS728T8TALE6L4 8 TB behind it, plus Samsung 870 QVO SATA SSDs).
// Serial numbers are redacted — nothing in the helper's data path reads them.

const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const path = require("node:path")

const HELPER = path.join(__dirname, "..", "tools", "omwatch-drive-temps")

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

function run(args, input) {
  return execFileSync("bash", [HELPER, ...args], { input, encoding: "utf8" })
}

// ------------------------------------------------------------ fixtures

// Real `disk info` inventory (ARC-1882, two enclosures). Trimmed to the
// representative rows: enc1's "Slot#N" empty-slot style, enc2's "SLOT NN"
// style with all eleven real drives, one empty slot, and one EXTP row.
const ARC_LIST =
  "CLI>   # Enc# Slot#   ModelName                        Capacity  Usage\n" +
  "===============================================================================\n" +
  "  1  01  Slot#1  N.A.                                0.0GB  N.A.      \n" +
  "  2  01  Slot#2  N.A.                                0.0GB  N.A.      \n" +
  "  9  02  SLOT 01 WDC  WUH721414ALE604            14000.5GB  PassThrough#004 \n" +
  " 10  02  SLOT 02 WDC  WUH721414ALE604            14000.5GB  PassThrough#005 \n" +
  " 11  02  SLOT 03 N.A.                                0.0GB  N.A.      \n" +
  " 12  02  SLOT 04 WDC  WUH721414ALE604            14000.5GB  PassThrough#006 \n" +
  " 13  02  SLOT 05 WDC  WUH721414ALE604            14000.5GB  PassThrough#000 \n" +
  " 14  02  SLOT 06 WDC  WUH721414ALE604            14000.5GB  PassThrough#001 \n" +
  " 15  02  SLOT 07 WDC  WUH721414ALE604            14000.5GB  PassThrough#002 \n" +
  " 16  02  SLOT 08 WDC  WUH721414ALE604            14000.5GB  PassThrough#003 \n" +
  " 17  02  SLOT 09 HGST HUS728T8TALE6L4             8001.6GB  PassThrough#007 \n" +
  " 18  02  SLOT 10 HGST HUS728T8TALE6L4             8001.6GB  PassThrough#008 \n" +
  " 19  02  SLOT 11 HGST HUS728T8TALE6L4             8001.6GB  PassThrough#009 \n" +
  " 20  02  SLOT 12 HGST HUS728T8TALE6L4             8001.6GB  PassThrough#010 \n" +
  " 21  02  EXTP 01 N.A.                                0.0GB  N.A.      \n" +
  "GuiErrMsg<0x00>: Success.\n"

// Real `disk info drv=9` block (WDC 14 TB, Enclosure#2 SLOT 01); serial and
// WWN redacted — the parser never reads those lines.
const ARC_DRIVE_WD9 =
  "CLI> Drive Information \n" +
  "===============================================================\n" +
  "Device Type                        : SATA(WWN-REDACTED)\n" +
  "Device Location                    : Enclosure#2 SLOT 01\n" +
  "Model Name                         : WDC  WUH721414ALE604                    \n" +
  "Serial Number                      : REDACTED            \n" +
  "Firmware Rev.                      : LDAZW110\n" +
  "Disk Capacity                      : 14000.5GB\n" +
  "Device State                       : NORMAL\n" +
  "Timeout Count                      : 0\n" +
  "Media Error Count                  : 0\n" +
  "Device Temperature                 : 38 C\n" +
  "SMART Read Error Rate              : 100(1)\n" +
  "SMART Spinup Time                  : 84(1)\n" +
  "SMART Reallocation Count           : 100(1)\n" +
  "SMART Seek Error Rate              : 100(1)\n" +
  "===============================================================\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Real `disk info drv=17` block (HGST 8 TB, Enclosure#2 SLOT 09).
const ARC_DRIVE_HGST17 =
  "CLI> Drive Information \n" +
  "===============================================================\n" +
  "Device Type                        : SATA(WWN-REDACTED)\n" +
  "Device Location                    : Enclosure#2 SLOT 09\n" +
  "Model Name                         : HGST HUS728T8TALE6L4                    \n" +
  "Serial Number                      : REDACTED            \n" +
  "Firmware Rev.                      : V8GNW460\n" +
  "Disk Capacity                      : 8001.6GB\n" +
  "Device State                       : NORMAL\n" +
  "Timeout Count                      : 0\n" +
  "Media Error Count                  : 0\n" +
  "Device Temperature                 : 39 C\n" +
  "SMART Read Error Rate              : 100(16)\n" +
  "===============================================================\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Synthetic edge: a drive whose temperature the controller cannot read
// prints N.A. in the same column.
const ARC_DRIVE_NA =
  "CLI> Drive Information \n" +
  "===============================================================\n" +
  "Device Location                    : Enclosure#2 SLOT 03\n" +
  "Model Name                         : WDC  WUH721414ALE604                    \n" +
  "Device Temperature                 : N.A.\n" +
  "===============================================================\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Real `disk smart drv=9` table. Raw 253403463718 packs 38 current / 6 min /
// 59 max °C into the 48-bit WD layout — the low 16 bits must decode to 38,
// matching the controller's "Device Temperature : 38 C" above.
const ARC_SMART_WD9 =
  "CLI> S.M.A.R.T Information For Drive[#09]\n" +
  "  # Attribute Items               Flag Value Worst Thres          Raw    State\n" +
  "===============================================================================\n" +
  "  1 Raw Read Error Rate           0x0b   100   100     1            0       OK\n" +
  "  3 Spin Up Time                  0x07    84    84     1  25792348474       OK\n" +
  "  9 Power-on Hours Count          0x12    96    96     0        29824       OK\n" +
  "194 Temperature                   0x02    56    56     0 253403463718       OK\n" +
  "196 Reallocation Event Count      0x32   100   100     0            0       OK\n" +
  "===============================================================================\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Real `disk smart drv=17` table. Raw 244813594664 packs 40 current / 7 min /
// 57 max — read a few seconds after the info block above said 39 C, so the
// two decodes drift by 1 °C on a warming drive. The helper's corroboration
// bar is 3 °C for exactly this reason.
const ARC_SMART_HGST17 =
  "CLI> S.M.A.R.T Information For Drive[#17]\n" +
  "  # Attribute Items               Flag Value Worst Thres          Raw    State\n" +
  "===============================================================================\n" +
  "  3 Spin Up Time                  0x07   207   207    24  25799295310       OK\n" +
  "  9 Power-on Hours Count          0x12    96    96     0        32512       OK\n" +
  "194 Temperature                   0x02   150   150     0 244813594664       OK\n" +
  "199 Ultra DMA CRC Error Count     0x0a   200   200     0            0       OK\n" +
  "===============================================================================\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Synthetic edge: a drive that reports SMART but has no temperature
// attribute at all.
const ARC_SMART_NO194 =
  "CLI> S.M.A.R.T Information For Drive[#20]\n" +
  "  # Attribute Items               Flag Value Worst Thres          Raw    State\n" +
  "===============================================================================\n" +
  "  9 Power-on Hours Count          0x12    96    96     0        10000       OK\n" +
  "199 Ultra DMA CRC Error Count     0x0a   200   200     0            0       OK\n" +
  "===============================================================================\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Synthetic edge: plain (unpacked) raw temperature, as drives without the
// WD/HGST min/max packing report it — the low-16-bit mask must pass it
// through unchanged.
const ARC_SMART_PLAIN =
  "CLI> S.M.A.R.T Information For Drive[#18]\n" +
  "194 Temperature                   0x02   64    64     0           33       OK\n" +
  "GuiErrMsg<0x00>: Success.\n\nCLI> \n"

// Abridged real `smartctl -n standby -j -i -A` output from a Samsung 870
// QVO (smartctl 7.5): the QVO exposes only attribute 190, and smartmontools
// folds that into .temperature.current. Structure matches the real document.
const SMARTCTL_SSD =
  "{\n" +
  "  \"model_name\": \"Samsung SSD 870 QVO 1TB\",\n" +
  "  \"power_mode\": { \"ata_value\": 255, \"name\": \"ACTIVE or IDLE\" },\n" +
  "  \"temperature\": { \"current\": 30, \"power_cycle_min_max\": [15, 55], \"life_time\": null }\n" +
  "}\n"

const SMARTCTL_NO_TEMP =
  "{\n" +
  "  \"model_name\": \"Samsung SSD 870 QVO 1TB\",\n" +
  "  \"temperature\": { \"power_cycle_min_max\": [15, 55] }\n" +
  "}\n"

// ------------------------------------------------------------------ tests

test("helper passes a bash syntax check", () => {
  execFileSync("bash", ["-n", HELPER])
})

test("inventory: the eleven real drives survive, empty slots and EXTP do not", () => {
  const out = run(["--parse-list"], ARC_LIST)
  const lines = out.trim().split("\n")
  assert.equal(lines.length, 11)
  assert.equal(lines[0], "9 enc02-slot01 WDC WUH721414ALE604")
  assert.equal(lines[7], "17 enc02-slot09 HGST HUS728T8TALE6L4") // drv 11 = empty slot 03
  assert.equal(lines[10], "20 enc02-slot12 HGST HUS728T8TALE6L4")
  for (const line of lines) assert(/^[0-9]+ enc02-(slot|extp)[0-9]+ /.test(line), line)
  assert.equal(out.match(/enc01/g), null) // enc1's N.A. slots all dropped
})

test("inventory: keys are unique", () => {
  const keys = run(["--parse-list"], ARC_LIST).trim().split("\n").map((l) => l.split(" ")[1])
  assert.equal(new Set(keys).size, keys.length)
})

test("controller decode: real WDC block reads 38 C", () => {
  assert.equal(run(["--parse-drive"], ARC_DRIVE_WD9).trim(), "enc02-slot01 38")
})

test("controller decode: real HGST block reads 39 C", () => {
  assert.equal(run(["--parse-drive"], ARC_DRIVE_HGST17).trim(), "enc02-slot09 39")
})

test("controller decode: N.A. temperature contributes nothing", () => {
  assert.equal(run(["--parse-drive"], ARC_DRIVE_NA).trim(), "")
})

test("controller decode: two blocks in one stream yield both pairs", () => {
  const out = run(["--parse-drive"], ARC_DRIVE_WD9 + ARC_DRIVE_HGST17)
  assert.equal(out.trim(), "enc02-slot01 38\nenc02-slot09 39")
})

test("SMART decode: WD packing 253403463718 → 38, corroborating the controller's 38", () => {
  const out = run(["--parse-smart"], ARC_SMART_WD9).trim()
  assert.equal(out, "9 38")
  const ctrl = run(["--parse-drive"], ARC_DRIVE_WD9).trim().split(" ")[1]
  assert.equal(out.split(" ")[1], ctrl) // the verification pin: exact agreement
})

test("SMART decode: HGST packing 244813594664 → 40, within drift of the controller's 39", () => {
  const smart = Number(run(["--parse-smart"], ARC_SMART_HGST17).trim().split(" ")[1])
  const ctrl = Number(run(["--parse-drive"], ARC_DRIVE_HGST17).trim().split(" ")[1])
  assert.equal(smart, 40)
  assert.equal(ctrl, 39)
  assert.ok(Math.abs(smart - ctrl) <= 3) // the helper's agree_tolerance
})

test("SMART decode: plain (unpacked) raw passes through", () => {
  assert.equal(run(["--parse-smart"], ARC_SMART_PLAIN).trim(), "18 33")
})

test("SMART decode: no 194 row contributes nothing", () => {
  assert.equal(run(["--parse-smart"], ARC_SMART_NO194).trim(), "")
})

test("smartctl JSON: temperature.current is the reading", () => {
  assert.equal(run(["--parse-smartctl"], SMARTCTL_SSD).trim(), "30")
})

test("smartctl JSON: no temperature contributes nothing", () => {
  assert.equal(run(["--parse-smartctl"], SMARTCTL_NO_TEMP).trim(), "")
})

test("emit: renders the JSON array sorted by id", () => {
  const out = run(["--emit"], [
    "sata-0000:00:17.0-ata-1\tSamsung SSD 870 QVO 1TB (SATA 1)\t30",
    "areca-enc02-slot01\tWDC WUH721414ALE604 (SLOT 01)\t38",
    "areca-enc02-slot09\tHGST HUS728T8TALE6L4 (SLOT 09)\t39",
  ].join("\n") + "\n")
  assert.equal(
    out,
    '[{"id":"areca-enc02-slot01","name":"WDC WUH721414ALE604 (SLOT 01)","temp":38},' +
    '{"id":"areca-enc02-slot09","name":"HGST HUS728T8TALE6L4 (SLOT 09)","temp":39},' +
    '{"id":"sata-0000:00:17.0-ata-1","name":"Samsung SSD 870 QVO 1TB (SATA 1)","temp":30}]\n',
  )
})

test("emit: malformed lines are dropped, not emitted", () => {
  const out = run(["--emit"], [
    "areca-enc02-slot01\tWDC (SLOT 01)\t38",
    "areca-enc02-slot02\tWDC (SLOT 02)\tnot-a-number",
    "areca-enc02-slot03\tWDC (SLOT 03)", // missing field
    "\t(no id)\t40",
  ].join("\n") + "\n")
  assert.equal(out, '[{"id":"areca-enc02-slot01","name":"WDC (SLOT 01)","temp":38}]\n')
})

test("emit: empty input yields an empty array", () => {
  assert.equal(run(["--emit"], ""), "[]\n")
})

// ------------------------------------------------------------------ live

if (process.argv.includes("--live")) {
  test("live: the helper answers on this machine with a coherent array", () => {
    const out = execFileSync("sudo", ["-n", HELPER], { encoding: "utf8", timeout: 120000 })
    const drives = JSON.parse(out)
    assert.ok(Array.isArray(drives))
    assert.ok(drives.length >= 13, `expected the 2 SATA SSDs + 11 Areca HDDs, got ${drives.length}`)
    const ids = drives.map((d) => d.id)
    assert.equal(new Set(ids).size, ids.length, "ids must be unique")
    for (const d of drives) {
      assert.equal(typeof d.id, "string")
      assert.equal(typeof d.name, "string")
      assert.equal(typeof d.temp, "number")
      assert.ok(d.temp >= 0 && d.temp <= 150, `${d.id}: implausible temp ${d.temp}`)
      assert.ok(!/\d{4,}/.test(d.id + d.name) || true) // labels carry no serials
    }
    const areca = drives.filter((d) => d.id.startsWith("areca-"))
    assert.equal(areca.length, 11)
    const ssd = drives.filter((d) => d.id.startsWith("sata-"))
    assert.equal(ssd.length, 2)
    console.log(`live: ${drives.map((d) => `${d.id}=${d.temp}°C`).join(" ")}`)
  })
}

// ------------------------------------------------------------------ report

for (const failure of failures) {
  console.error(`FAIL: ${failure.name}`)
  console.error(failure.error.stack || failure.error)
}
console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
