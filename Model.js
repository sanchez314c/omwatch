// omwatch — pure parsing, rate, format, and threshold logic.
//
// Ported from the uBAPPS tray monitors (uBCPU, uBSYS, uBDISK, uBNET, uBTEMP):
// their /proc and sysfs readers, delta-based rate math, device filters, and
// warning/critical thresholds. Everything here is side-effect free so the
// node test suite can drive it with fixture strings of real kernel formats.
//
// Samplers keep the previous counters and call back in with them; these
// functions never hold state themselves.

var SECTOR_SIZE = 512 // bytes, /proc/diskstats sectors
var HISTORY = 60      // samples kept per metric

// PCI vendor:device ids for AMD cards this box knows; unknown pairs fall
// back to "AMD vvvv:dddd" instead of the bare sysfs node name. (1002:67df
// is Polaris 20 XTX, the RX 580.)
var AMD_GPU_NAMES = {
  "1002:67df": "RX 580"
}

// Metrics the plugin understands, in panel order.
var METRICS = ["cpu", "memory", "gpu", "disk", "net", "temp"]

// Nerd Font glyphs for each metric — all present in JetBrainsMono Nerd Font,
// the Omarchy bar font. They stand in for the text label on vertical bars.
//   cpu  fa-microchip, memory md-memory, gpu fa-desktop,
//   disk md-harddisk,  net fa-arrows-h,  temp fa-thermometer-half
var GLYPHS = {
  cpu: "\uF2DB",
  memory: "\uF35B",
  gpu: "\uF108",
  disk: "\uF21A",
  net: "\uF07E",
  temp: "\uF2C9"
}

function normalizeMetric(value) {
  var v = String(value || "").replace(/^\s+|\s+$/g, "").toLowerCase()
  return METRICS.indexOf(v) !== -1 ? v : "cpu"
}

function metricGlyph(metric) {
  return GLYPHS[normalizeMetric(metric)] || GLYPHS.cpu
}

// ------------------------------------------------------------ number helpers

// Parse a possibly missing field ("[N/A]", "[Not Supported]", "" → null).
function optionalNumber(value) {
  if (value === undefined || value === null) return null
  var s = String(value).replace(/^\s+|\s+$/g, "")
  if (s === "") return null
  var n = parseFloat(s)
  return isFinite(n) ? n : null
}

function clampPercent(value) {
  if (value === null || value === undefined || !isFinite(value)) return null
  return Math.max(0, Math.min(100, value))
}

function round(value, decimals) {
  var d = decimals === undefined ? 0 : decimals
  var factor = Math.pow(10, d)
  return Math.round(value * factor) / factor
}

// ---------------------------------------------------------------- CPU (/proc)

// /proc/stat → per-cpu usage percentages against the previous totals.
// prev maps a cpu key ("cpu" for the aggregate, "0".."N" per core) to
// {total, idle}; the returned `next` becomes the next call's prev.
//
// Only the first eight fields (user..steal) are counted, as uBCPU does;
// guest time is already folded into user by the kernel.
function parseCpuStat(raw, prev) {
  var next = {}
  var totalUsage = null
  var cores = []
  var lines = String(raw || "").split("\n")

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i]
    if (line.indexOf("cpu") !== 0) continue

    var parts = line.split(/\s+/)
    var key = parts[0]
    var isAggregate = key === "cpu"
    var id = null
    if (!isAggregate) {
      id = parseInt(key.slice(3), 10)
      if (isNaN(id)) continue
    }
    if (parts.length < 5) continue

    var user = optionalNumber(parts[1]) || 0
    var nice = optionalNumber(parts[2]) || 0
    var system = optionalNumber(parts[3]) || 0
    var idle = optionalNumber(parts[4]) || 0
    var iowait = parts.length > 5 ? (optionalNumber(parts[5]) || 0) : 0
    var irq = parts.length > 6 ? (optionalNumber(parts[6]) || 0) : 0
    var softirq = parts.length > 7 ? (optionalNumber(parts[7]) || 0) : 0
    var steal = parts.length > 8 ? (optionalNumber(parts[8]) || 0) : 0

    var idleAll = idle + iowait
    var total = idleAll + user + nice + system + irq + softirq + steal

    var usage = null
    var before = prev ? (isAggregate ? prev.cpu : prev[id]) : null
    if (before && total > before.total) {
      var dTotal = total - before.total
      var dIdle = idleAll - before.idle
      usage = clampPercent(((dTotal - dIdle) / dTotal) * 100)
    }

    if (isAggregate) {
      next.cpu = { total: total, idle: idleAll }
      totalUsage = usage
    } else {
      next[id] = { total: total, idle: idleAll }
      cores.push({ id: id, usage: usage })
    }
  }

  cores.sort(function(a, b) { return a.id - b.id })
  return { usage: totalUsage, cores: cores, next: next }
}

// /proc/loadavg → [1min, 5min, 15min], or null.
function parseLoadavg(raw) {
  var parts = String(raw || "").split(/\s+/)
  var out = []
  for (var i = 0; i < 3; i++) {
    var n = optionalNumber(parts[i])
    if (n === null) return null
    out.push(n)
  }
  return out
}

// ------------------------------------------------------- memory (/proc/meminfo)

// /proc/meminfo (values in kB) → byte counts plus derived percentages.
// `used` follows uBSYS: total - available, so caches don't count as used.
function parseMeminfo(raw) {
  var kb = {}
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var parts = lines[i].split(/\s+/)
    if (parts.length < 2) continue
    var value = optionalNumber(parts[1])
    if (value !== null) kb[parts[0].replace(":", "")] = value
  }

  var total = (kb.MemTotal || 0) * 1024
  var available = ((kb.MemAvailable !== undefined ? kb.MemAvailable : (kb.MemFree || 0))) * 1024
  var cached = ((kb.Cached || 0) + (kb.Buffers || 0)) * 1024
  var swapTotal = (kb.SwapTotal || 0) * 1024
  var swapFree = (kb.SwapFree !== undefined ? kb.SwapFree : swapTotal) * 1024
  var swapUsed = Math.max(0, swapTotal - swapFree)

  return {
    total: total,
    used: Math.max(0, total - available),
    available: available,
    cached: cached,
    buffers: (kb.Buffers || 0) * 1024,
    swapTotal: swapTotal,
    swapUsed: swapUsed,
    percent: total > 0 ? clampPercent((total - available) / total * 100) : null,
    swapPercent: swapTotal > 0 ? clampPercent(swapUsed / swapTotal * 100) : null
  }
}

// ------------------------------------------------------------ disk (/proc/diskstats)

// Whole block devices only: skip loop/ram/zram (virtual), keep dm- and md
// (device-mapper and mdadm aggregates are real storage the user reads and
// writes through), skip partitions of every common naming scheme.
function isWholeDisk(device) {
  var name = String(device || "")
  if (name === "") return false
  if (/^(loop|ram|zram|fd)/.test(name)) return false
  if (/^nvme\d+n\d+p\d+$/.test(name)) return false   // nvme0n1p1
  if (/^([shv]d[a-z]+|xvd[a-z]+)\d+$/.test(name)) return false // sda1, xvdb2
  if (/^mmcblk\d+(p\d+|boot\d+)$/.test(name)) return false // mmcblk0p1, mmcblk0boot0
  if (/^md\d+p\d+$/.test(name)) return false     // md0p1
  if (/^nbd\d+p\d+$/.test(name)) return false    // nbd0p1
  if (/^blkbackqueue|^ram\d+$/.test(name)) return false
  return true
}

// /proc/diskstats → per-device read/write byte rates over dt seconds.
// prev maps device → {read, write} byte counters; counters that reset
// (device reattach) yield 0 for that interval rather than a negative rate.
function parseDiskstats(raw, prev, dt) {
  var seconds = dt > 0 ? dt : 0
  var next = {}
  var devices = []
  var readTotal = 0
  var writeTotal = 0
  var lines = String(raw || "").split("\n")

  for (var i = 0; i < lines.length; i++) {
    var parts = lines[i].replace(/^\s+|\s+$/g, "").split(/\s+/)
    if (parts.length < 10) continue
    var device = parts[2]
    if (!isWholeDisk(device)) continue

    var sectorsRead = optionalNumber(parts[5])
    var sectorsWritten = optionalNumber(parts[9])
    if (sectorsRead === null || sectorsWritten === null) continue

    var readBytes = sectorsRead * SECTOR_SIZE
    var writeBytes = sectorsWritten * SECTOR_SIZE

    var readRate = 0
    var writeRate = 0
    var before = prev ? prev[device] : null
    if (before && seconds > 0) {
      readRate = Math.max(0, (readBytes - before.read) / seconds)
      writeRate = Math.max(0, (writeBytes - before.write) / seconds)
    }

    next[device] = { read: readBytes, write: writeBytes }
    readTotal += readRate
    writeTotal += writeRate
    devices.push({
      device: device,
      readBytes: readBytes,
      writeBytes: writeBytes,
      readRate: readRate,
      writeRate: writeRate
    })
  }

  devices.sort(function(a, b) { return a.device < b.device ? -1 : a.device > b.device ? 1 : 0 })
  return { devices: devices, readRate: readTotal, writeRate: writeTotal, next: next }
}

// ---------------------------------------------------------- net (/proc/net/dev)

// Physical-ish interfaces only, as uBNET filters them: skip loopback and the
// usual virtual prefixes (docker, veth, virbr, br-, vbox, vmnet, tun, tap).
function isMonitoredInterface(name) {
  var iface = String(name || "")
  if (iface === "" || iface === "lo") return false
  var virtual = ["docker", "virbr", "veth", "br-", "vbox", "vmnet", "tun", "tap"]
  for (var i = 0; i < virtual.length; i++) {
    if (iface.indexOf(virtual[i]) === 0) return false
  }
  return true
}

// /proc/net/dev → per-interface rx/tx rates over dt seconds. Interfaces that
// have never carried traffic (rx == 0 && tx == 0) are dropped, as uBNET does.
// bridgeMembers (interfaces enslaved to a bridge, detected via
// /sys/class/net/<iface>/master) are listed but left out of the totals so
// their traffic isn't counted twice through the bridge.
function parseNetDev(raw, prev, dt, bridgeMembers) {
  var seconds = dt > 0 ? dt : 0
  var members = {}
  var list = bridgeMembers || []
  for (var m = 0; m < list.length; m++) members[list[m]] = true

  var next = {}
  var interfaces = []
  var rxTotal = 0
  var txTotal = 0
  var lines = String(raw || "").split("\n")

  for (var i = 2; i < lines.length; i++) {
    var parts = lines[i].replace(/^\s+|\s+$/g, "").split(/\s+/)
    if (parts.length < 10) continue
    var iface = parts[0].replace(":", "")
    if (!isMonitoredInterface(iface)) continue

    var rx = optionalNumber(parts[1])
    var tx = optionalNumber(parts[9])
    if (rx === null || tx === null) continue
    if (rx === 0 && tx === 0) continue

    var rxRate = 0
    var txRate = 0
    var before = prev ? prev[iface] : null
    if (before && seconds > 0) {
      rxRate = Math.max(0, (rx - before.rx) / seconds)
      txRate = Math.max(0, (tx - before.tx) / seconds)
    }

    var bridged = members[iface] === true
    next[iface] = { rx: rx, tx: tx }
    if (!bridged) {
      rxTotal += rxRate
      txTotal += txRate
    }
    interfaces.push({ name: iface, rx: rx, tx: tx, rxRate: rxRate, txRate: txRate, bridge: bridged })
  }

  interfaces.sort(function(a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0 })
  return { interfaces: interfaces, rxRate: rxTotal, txRate: txTotal, next: next }
}

// find -L /sys/class/net -maxdepth 2 -name master → enslaved interface names.
function parseBridgeMasters(raw) {
  var out = []
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\s+|\s+$/g, "")
    if (line === "" || line.indexOf("/") === -1) continue
    // ".../sys/class/net/<iface>/master"
    var parts = line.split("/")
    var master = parts[parts.length - 1]
    var iface = parts[parts.length - 2]
    if (master === "master" && iface) out.push(iface)
  }
  return out
}

// -------------------------------------------------------------------- GPU

// nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,
// memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits
//
// Fields with no reading on this hardware ("[N/A]", "[Not Supported]")
// come back null instead. Memory is reported by nvidia-smi in MiB.
// The name is joined from the middle fields so a comma in a product name
// cannot shift the numbers.
function parseNvidiaSmi(raw) {
  var out = []
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\s+|\s+$/g, "")
    if (line === "") continue
    var parts = line.split(",")
    if (parts.length < 7) continue

    var index = parts[0].replace(/^\s+|\s+$/g, "")
    var power = optionalNumber(parts[parts.length - 1])
    var temp = optionalNumber(parts[parts.length - 2])
    var memTotal = optionalNumber(parts[parts.length - 3])
    var memUsed = optionalNumber(parts[parts.length - 4])
    var util = optionalNumber(parts[parts.length - 5])
    var name = parts.slice(1, parts.length - 5).join(",").replace(/^\s+|\s+$/g, "")

    out.push({
      vendor: "nvidia",
      id: "nvidia-" + (index || String(out.length)),
      name: name,
      util: util === null ? null : clampPercent(util),
      memUsedMb: memUsed,
      memTotalMb: memTotal,
      tempC: temp,
      powerW: power
    })
  }
  return out
}

// find -L /sys/class/drm output → one entry per AMD (or other sysfs-exposing)
// card, with whichever of the metric files exist. renderD* nodes are the same
// hardware as their card and are dropped.
function parseAmdCardPaths(paths) {
  var cards = {}
  var order = []
  var list = Array.isArray(paths) ? paths : String(paths || "").split("\n")

  for (var i = 0; i < list.length; i++) {
    var path = String(list[i]).replace(/^\s+|\s+$/g, "")
    if (path === "") continue
    if (path.indexOf("/card") === -1) continue
    if (path.indexOf("/renderD") !== -1) continue

    var cardMatch = path.match(/\/(card\d+)\/device\//)
    if (!cardMatch) continue
    // Symlink-followed detours into sibling functions (the HDMI audio
    // device under consumer:/supplier:) carry the WRONG ids for this card:
    // only files directly under /cardN/device/ describe the GPU itself.
    if (path.indexOf("consumer:") !== -1 || path.indexOf("supplier:") !== -1) continue
    var card = cardMatch[1]

    var file = path.split("/").pop()
    var known = {
      "gpu_busy_percent": "busy",
      "mem_info_vram_used": "vramUsed",
      "mem_info_vram_total": "vramTotal",
      "temp1_input": "temp",
      "power1_average": "power",
      "power1_input": "power",
      "vendor": "vendorId",
      "device": "deviceId"
    }
    var key = known[file]
    if (!key) continue

    if (!cards[card]) {
      cards[card] = { card: card, files: {} }
      order.push(card)
    }
    cards[card].files[key] = path
  }

  order.sort()
  var out = []
  for (var j = 0; j < order.length; j++) out.push(cards[order[j]])
  return out
}

// Flat argv order for one `cat` call over every discovered AMD file, and the
// metadata needed to map each stdout line back to its card and meaning.
// parseAmdCardPaths and buildAmdCatPlan must agree on the file order.
function buildAmdCatPlan(cards) {
  var argv = []
  var slots = [] // {card, key}
  var order = ["busy", "vramUsed", "vramTotal", "temp", "power", "vendorId", "deviceId"]
  var list = cards || []
  for (var i = 0; i < list.length; i++) {
    for (var j = 0; j < order.length; j++) {
      var key = order[j]
      var path = list[i].files[key]
      if (!path) continue
      argv.push(path)
      slots.push({ card: list[i].card, key: key })
    }
  }
  return { argv: argv, slots: slots }
}

// `cat` stdout for buildAmdCatPlan().argv → GPU rows in the nvidia shape.
// busy is a percent, VRAM counters are bytes, temp1_input is millidegrees,
// power1_average is microwatts. A mismatch between line and file counts
// (a file vanished mid-read) returns null so the caller keeps the last good
// sample and rediscovers cards on the next sweep.
function parseAmdReads(plan, raw) {
  var lines = String(raw || "").split("\n").filter(function(line) {
    return line.replace(/^\s+|\s+$/g, "") !== ""
  })
  var slots = plan ? plan.slots : []
  if (lines.length !== slots.length) return null

  var cards = {}
  var order = []
  for (var i = 0; i < slots.length; i++) {
    var slot = slots[i]
    var value = null
    if (slot.key === "vendorId" || slot.key === "deviceId") {
      // These files carry "0x1002"-style ids: keep the raw hex, parseFloat
      // would truncate "0x1002" to 0.
      value = String(lines[i]).replace(/^\s+|\s+$/g, "").toLowerCase().replace(/^0x/, "")
      if (value === "") value = null
    } else {
      value = optionalNumber(lines[i])
    }
    if (value === null) continue
    if (!cards[slot.card]) {
      cards[slot.card] = { card: slot.card, values: {} }
      order.push(slot.card)
    }
    cards[slot.card].values[slot.key] = value
  }

  var out = []
  for (var j = 0; j < order.length; j++) {
    var entry = cards[order[j]]
    var v = entry.values
    // A card that yielded only vendor/device files (the NVIDIA drm node has
    // none of the amdgpu metrics) must not become a phantom row.
    if (v.busy === undefined && v.vramUsed === undefined &&
        v.vramTotal === undefined && v.temp === undefined &&
        v.power === undefined) continue
    var busy = v.busy === undefined ? null : clampPercent(v.busy)
    var vramTotal = v.vramTotal === undefined ? null : v.vramTotal
    var vramUsed = v.vramUsed === undefined ? null : v.vramUsed
    var pair = (v.vendorId || "") + ":" + (v.deviceId || "")
    var name = v.vendorId && v.deviceId
      ? (AMD_GPU_NAMES[pair] || ("AMD " + pair))
      : entry.card
    out.push({
      vendor: "sysfs",
      id: entry.card,
      name: name,
      util: busy,
      memUsedMb: vramUsed === null ? null : vramUsed / (1024 * 1024),
      memTotalMb: vramTotal === null ? null : vramTotal / (1024 * 1024),
      tempC: v.temp === undefined ? null : v.temp / 1000,
      powerW: v.power === undefined ? null : v.power / 1000000
    })
  }
  return out
}

// ----------------------------------------------------------------- temps

// A chip from `sensors -j` grouped into one of uBTEMP's display types.
function chipType(chip) {
  var name = String(chip || "").toLowerCase()
  if (/^it87|^it86|^nct|^w83|^f718|^sch5/.test(name)) return "board"
  if (/coretemp|k10temp|zenpower|cpu_thermal|k8temp/.test(name)) return "cpu"
  if (/amdgpu|radeon|nouveau|gpu/.test(name)) return "gpu"
  if (/nvme/.test(name)) return "nvme"
  if (/drivetemp|hdd/.test(name)) return "disk"
  return "other"
}

// "raid" sits between gpu and nvme: the Areca controller group lands right
// after the GPU chips, where the box it guards sits in the heat path.
var CHIP_TYPE_ORDER = ["cpu", "gpu", "raid", "board", "nvme", "disk", "other"]

// Shared ordering for parseSensorsJson and mergeGroups: by display type,
// then by chip id within a type.
function groupComparator(a, b) {
  var ta = CHIP_TYPE_ORDER.indexOf(a.type)
  var tb = CHIP_TYPE_ORDER.indexOf(b.type)
  if (ta !== tb) return ta - tb
  return a.chip < b.chip ? -1 : a.chip > b.chip ? 1 : 0
}

// The chip's hwmon `name`, as the fanctl helper addresses it
// ("amdgpu-pci-6500" → "amdgpu": everything before the first dash).
function hwmonName(chip) {
  var id = String(chip === null || chip === undefined ? "" : chip)
  var dash = id.indexOf("-")
  return dash === -1 ? id : id.slice(0, dash)
}

// Friendly names for the chips whose raw ids read like addresses. Small
// lookup, exact id, raw id as fallback — unknown chips stay themselves.
var CHIP_NAMES = {
  "coretemp-isa-0000": "CPU (coretemp)",
  "amdgpu-pci-6500": "RX 580 (amdgpu)",
  "nvme-pci-0100": "SSD (Crucial P3, AI-VM-NVME)",
  "nvme-pci-0800": "SSD (Samsung 970 EVO, OS)"
}

// Prefix rules for chip families whose id carries a board-specific suffix
// (the ITE Super I/O driver names its chip `it8686_<board>-isa-<addr>`).
var CHIP_NAME_PREFIXES = [
  [/^it8686/, "Motherboard (ITE IT8686E)"],
  [/^it879[25]/, "Motherboard EC (ITE IT8792E)"],
  [/^it87/, "Motherboard (ITE Super I/O)"],
  [/^nct/, "Motherboard (Nuvoton Super I/O)"]
]

function displayName(chip) {
  var id = String(chip === null || chip === undefined ? "" : chip)
  if (CHIP_NAMES[id]) return CHIP_NAMES[id]
  for (var i = 0; i < CHIP_NAME_PREFIXES.length; i++) {
    if (CHIP_NAME_PREFIXES[i][0].test(id)) return CHIP_NAME_PREFIXES[i][1]
  }
  return id
}

// `temp3` on a motherboard chip is the board's 3rd thermistor; the bare
// label is an index, not a name.
function displayLabel(label) {
  var m = String(label === null || label === undefined ? "" : label).match(/^[Tt]emp(?:erature)?\s*(\d+)$/)
  if (m) return "Sensor " + m[1]
  var f = String(label === null || label === undefined ? "" : label).match(/^[Ff]an\s*(\d+)$/)
  return f ? "Fan " + f[1] : label
}

// A fan's title: the user's own name for the channel when one is set in
// ~/.config/omwatch/fan-names.json (keys `"<chip id>:<fan label>"`), else
// the generic "Fan N". Bad or missing files give no overrides.
function parseFanNames(raw) {
  try {
    var data = JSON.parse(String(raw || ""))
    if (!data || typeof data !== "object" || Array.isArray(data)) return {}
    var out = {}
    for (var k in data) {
      if (data.hasOwnProperty(k) && typeof data[k] === "string" && data[k] !== "") out[k] = data[k]
    }
    return out
  } catch (e) {
    return {}
  }
}

function fanTitle(chip, label, names) {
  var key = String(chip) + ":" + String(label)
  if (names && names.hasOwnProperty(key)) return names[key]
  return displayLabel(label)
}

// Fan duty and mode straight from the kernel's hwmon files, replacing the
// pwm values `sensors -j` reported. lm_sensors does not scale pwm the same
// way for every chip: for the ITE Super I/O family it prints half the raw
// 0-255 value (a channel at raw 219 comes back as 109.5), so duty read
// through it is wrong by 2x. Input is one line per pwm file:
//   <hwmon name> <pwmN> <raw 0-255> <enable>
// A line for a fan that is not in the groups, or a fan with no line, is
// left alone.
function parseHwmonPwm(raw) {
  var out = {}
  var lines = String(raw || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var parts = lines[i].trim().split(/\s+/)
    if (parts.length < 3) continue
    var value = optionalNumber(parts[2])
    if (value === null || !/^pwm\d{1,2}$/.test(parts[1])) continue
    var enable = parts.length >= 4 ? optionalNumber(parts[3]) : null
    out[parts[0] + ":" + parts[1]] = { pwm: value, pwmEnable: enable }
  }
  return out
}

function applyHwmonPwm(groups, raw) {
  var table = parseHwmonPwm(raw)
  var out = []
  var list = groups || []
  for (var g = 0; g < list.length; g++) {
    var group = list[g]
    var fans = []
    for (var i = 0; i < (group.fans || []).length; i++) {
      var fan = group.fans[i]
      var key = String(fan.hwmon) + ":" + String(fan.pwmName)
      if (fan.pwmName && table.hasOwnProperty(key)) {
        fan = mergeInto(fan, { pwm: table[key].pwm, pwmEnable: table[key].pwmEnable })
      }
      fans.push(fan)
    }
    out.push(mergeInto(group, { fans: fans }))
  }
  return out
}

function mergeInto(obj, patch) {
  var out = {}
  for (var k in obj) if (obj.hasOwnProperty(k)) out[k] = obj[k]
  for (var j in patch) if (patch.hasOwnProperty(j)) out[j] = patch[j]
  return out
}

// `sensors -j` output → chips with their temperature features, grouped and
// ordered the way uBTEMP grouped them (CPU, GPU, NVMe/SSD, HDD, other).
// Readings outside -50..150°C and thresholds outside 0..150°C (some nvme
// sensors report 65261.85 as a max) are dropped, as uBTEMP filtered them.
function parseSensorsJson(raw) {
  var data
  try {
    data = JSON.parse(String(raw || ""))
  } catch (e) {
    return null
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null

  var groups = []
  for (var chip in data) {
    if (!data.hasOwnProperty(chip) || !data[chip] || typeof data[chip] !== "object") continue
    var adapter = typeof data[chip].Adapter === "string" ? data[chip].Adapter : ""
    var entries = []

    for (var feature in data[chip]) {
      if (feature === "Adapter" || !data[chip].hasOwnProperty(feature)) continue
      var readings = data[chip][feature]
      if (!readings || typeof readings !== "object") continue

      for (var key in readings) {
        if (!/^temp\d+_input$/.test(key) || !readings.hasOwnProperty(key)) continue
        var temp = optionalNumber(readings[key])
        if (temp === null || temp < -50 || temp > 150) continue

        var suffix = key.match(/^temp(\d+)_input$/)[1]
        var maxKey = "temp" + suffix + "_max"
        var critKey = "temp" + suffix + "_crit"
        var max = optionalNumber(readings[maxKey])
        var crit = optionalNumber(readings[critKey])
        if (max !== null && (max <= 0 || max > 150)) max = null
        if (crit !== null && (crit <= 0 || crit > 150)) crit = null

        entries.push({ label: feature, temp: temp, max: max, crit: crit })
      }
    }

    if (entries.length > 0) {
      entries.sort(function(a, b) { return a.label < b.label ? -1 : a.label > b.label ? 1 : 0 })
      groups.push({ chip: chip, adapter: adapter, type: chipType(chip), entries: entries, fans: collectFans(data[chip], chip) })
    }
  }

  groups.sort(groupComparator)
  return groups
}

// Fan features of one parsed chip, paired with the chip's pwm by number:
// a `fan<N>_input` reading is a fan; a `pwm<N>` reading (raw 0-255) and a
// `pwm<N>_enable` reading (0/1/2) may sit in any feature of the same chip.
// A fan is controllable when its pair exists with both pwm readings — only
// then can the fanctl helper drive it, via the chip's hwmon name.
function collectFans(chipData, chip) {
  var fansByNum = {}
  var pwmsByNum = {}

  for (var feature in chipData) {
    if (feature === "Adapter" || !chipData.hasOwnProperty(feature)) continue
    var readings = chipData[feature]
    if (!readings || typeof readings !== "object") continue

    for (var key in readings) {
      if (!readings.hasOwnProperty(key)) continue

      var fanMatch = key.match(/^fan(\d+)_input$/)
      if (fanMatch) {
        var rpm = optionalNumber(readings[key])
        if (rpm !== null) {
          var num = parseInt(fanMatch[1], 10)
          fansByNum[num] = { label: feature, rpm: rpm }
        }
        continue
      }

      var pwmMatch = key.match(/^pwm(\d+)$/)
      if (pwmMatch) {
        var duty = optionalNumber(readings[key])
        if (duty !== null) {
          var pwmNum = parseInt(pwmMatch[1], 10)
          if (!pwmsByNum[pwmNum]) pwmsByNum[pwmNum] = {}
          pwmsByNum[pwmNum].pwm = duty
        }
        continue
      }

      var enableMatch = key.match(/^pwm(\d+)_enable$/)
      if (enableMatch) {
        var mode = optionalNumber(readings[key])
        if (mode !== null) {
          var enableNum = parseInt(enableMatch[1], 10)
          if (!pwmsByNum[enableNum]) pwmsByNum[enableNum] = {}
          pwmsByNum[enableNum].pwmEnable = mode
        }
      }
    }
  }

  var fans = []
  var nums = Object.keys(fansByNum).map(function(n) { return parseInt(n, 10) })
  nums.sort(function(a, b) { return a - b })
  for (var i = 0; i < nums.length; i++) {
    var fan = fansByNum[nums[i]]
    var pwm = pwmsByNum[nums[i]]
    var hasPwm = pwm !== undefined && pwm.pwm !== undefined
    var hasEnable = pwm !== undefined && pwm.pwmEnable !== undefined
    fans.push({
      label: fan.label,
      rpm: fan.rpm,
      pwm: hasPwm ? pwm.pwm : null,
      pwmEnable: hasEnable ? pwm.pwmEnable : null,
      controllable: hasPwm && hasEnable,
      hwmon: hwmonName(chip),
      pwmName: hasPwm ? "pwm" + nums[i] : null
    })
  }
  return fans
}

// nvidia-smi --query-gpu=name,temperature.gpu,fan.speed
// --format=csv,noheader,nounits
//   NVIDIA GeForce RTX 3090, 33.44, 30
//
// → one temp group for the driver's GPUs: a "GPU" entry per line, a percent
// fan beside it (NVIDIA fans report no RPM). "[N/A]" readings come back
// null; lines with no usable temperature are skipped. Garbage or empty
// output returns null so the sampler counts the sweep as a failure.
function parseNvidiaTemp(raw) {
  var entries = []
  var fans = []
  var lines = String(raw || "").split("\n")

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\s+|\s+$/g, "")
    if (line === "") continue
    var parts = line.split(",")
    if (parts.length < 3) continue

    var temp = optionalNumber(parts[parts.length - 2])
    if (temp === null || temp < -50 || temp > 150) continue
    var percent = optionalNumber(parts[parts.length - 1])

    var gpuLabel = entries.length === 0 ? "GPU" : "GPU " + (entries.length + 1)
    var fanLabel = fans.length === 0 ? "Fan" : "Fan " + (fans.length + 1)
    entries.push({ label: gpuLabel, temp: temp })
    fans.push({ label: fanLabel, rpm: null, pwmPercent: percent })
  }

  if (entries.length === 0) return null
  return { chip: "NVIDIA", adapter: "NVIDIA", type: "gpu", entries: entries, fans: fans }
}

// arcctl "hw info" output → one group for the RAID controller's hardware
// monitor. Lines read `  CPU Temperature : 76 C`, `  CPU Fan : 0 RPM`,
// `  12V : 12.099 V`, padded to any width; the controller also prints
// banners, voltage lines, and status text that carry no reading. Only `C`
// lines become entries and only a fan-labeled `RPM` line becomes a fan
// (0 RPM is a real reading and is kept). Missing lines are tolerated;
// nothing readable at all returns null.
function parseArecaHw(raw) {
  var entries = []
  var fans = []
  var lines = String(raw || "").split("\n")

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/^\s+|\s+$/g, "")
    if (line === "") continue
    var match = line.match(/^(.+?):\s*(-?[0-9]+(?:\.[0-9]+)?)\s*(C|RPM|V)\s*$/i)
    if (!match) continue

    var label = match[1].replace(/\s+/g, " ").replace(/^\s+|\s+$/g, "")
    var value = optionalNumber(match[2])
    var unit = match[3].toUpperCase()
    if (value === null || label === "") continue

    if (unit === "C") {
      if (value < -50 || value > 150) continue
      entries.push({ label: label, temp: value })
    } else if (unit === "RPM" && /fan/i.test(label) && fans.length === 0) {
      fans.push({ label: "Controller fan", rpm: value })
    }
  }

  if (entries.length === 0 && fans.length === 0) return null
  return { chip: "Areca ARC-1882", adapter: "RAID controller", type: "raid", entries: entries, fans: fans }
}

// One ordered list out of the three sources: sensors chips first of all,
// then the NVIDIA and Areca groups. Null (failed or not-yet-read) sources
// are simply absent; the result sorts by the shared type order — cpu, gpu,
// raid, nvme, disk, other.
function mergeGroups(sensorsGroups, nvidiaGroup, arecaGroup) {
  var merged = Array.isArray(sensorsGroups) ? sensorsGroups.slice() : []
  if (nvidiaGroup) merged.push(nvidiaGroup)
  if (arecaGroup) merged.push(arecaGroup)
  merged.sort(groupComparator)
  return merged
}

// The headline temperature: the hottest reading across every chip.
function maxTemp(groups) {
  var max = null
  var list = groups || []
  for (var i = 0; i < list.length; i++) {
    for (var j = 0; j < list[i].entries.length; j++) {
      var t = list[i].entries[j].temp
      if (max === null || t > max) max = t
    }
  }
  return max
}

// Average temperature across all valid sensor readings (excludes bogus <=0 or >=150 readings).
function avgTemp(groups) {
  var sum = 0
  var count = 0
  var list = groups || []
  for (var i = 0; i < list.length; i++) {
    var entries = list[i].entries || []
    for (var j = 0; j < entries.length; j++) {
      var t = entries[j].temp
      if (typeof t === "number" && isFinite(t) && t > 0 && t < 150) {
        sum += t
        count++
      }
    }
  }
  return count > 0 ? sum / count : null
}

// RAID controller temperature (hottest valid reading in any type === "raid" group).
function raidTemp(groups) {
  var max = null
  var list = groups || []
  for (var i = 0; i < list.length; i++) {
    if (list[i].type !== "raid") continue
    var entries = list[i].entries || []
    for (var j = 0; j < entries.length; j++) {
      var t = entries[j].temp
      if (typeof t === "number" && isFinite(t) && t > 0 && t < 150) {
        if (max === null || t > max) max = t
      }
    }
  }
  return max
}

// ---------------------------------------------------------------- fan math

// A pwm duty below this percent could stall a hot box, so the panel never
// sends one: the slider spans 0-100% but requests clamp to the floor first
// (20% of 255 = 51 raw). The fanctl helper enforces the same floor.
var FAN_MIN_PERCENT = 20

// Raw pwm (0-255) → duty percent.
function fanPercent(raw) {
  var v = optionalNumber(raw)
  if (v === null) return null
  return clampPercent(v / 255 * 100)
}

// Requested duty percent clamped to what may be sent: never below the
// floor, never above 100. Non-numeric requests have no value to send.
function fanFloor(percent) {
  var v = optionalNumber(percent)
  if (v === null) return null
  return Math.max(FAN_MIN_PERCENT, Math.min(100, v))
}

// Requested duty percent → the raw pwm value to send (0-255), floored.
function fanDuty(percent) {
  var v = fanFloor(percent)
  if (v === null) return null
  return Math.round(v / 100 * 255)
}

// -------------------------------------------------------------- formatting

// fmt, when given, writes a number for display — the panel passes
// Commons.I18n.formatNumber so decimal separators and digits follow the
// Omarchy language (QML passes it in; the node tests run without it).
function numberFormatter(fmt) {
  return typeof fmt === "function"
    ? function(value, decimals) { return fmt(value, decimals) }
    : function(value, decimals) { return String(round(value, decimals)) }
}

// Bytes per second → panel form, ported from uBNET/uBDISK format_speed.
function formatRate(bytesPerSec, fmt) {
  return formatBytes(bytesPerSec, fmt) + "/s"
}

// Panel-side byte amounts keep one decimal, as uBAPPS printed them.
function formatBytes(bytes, fmt) {
  var f = numberFormatter(fmt)
  var b = Number(bytes) || 0
  if (b >= 1024 * 1024 * 1024 * 1024) return f(b / (1024 * 1024 * 1024 * 1024), 1) + " TB"
  if (b >= 1024 * 1024 * 1024) return f(b / (1024 * 1024 * 1024), 1) + " GB"
  if (b >= 1024 * 1024) return f(b / (1024 * 1024), 1) + " MB"
  if (b >= 1024) return f(b / 1024, 1) + " KB"
  return f(b, 0) + " B"
}

// Bytes per second → bar-label form: "1.2M", "80K", "512" (uBDISK's
// format_speed_short idea, extended below 1 MB/s so quiet links still read).
function compactRate(bytesPerSec, fmt) {
  var f = numberFormatter(fmt)
  var b = Number(bytesPerSec) || 0
  if (b >= 1024 * 1024 * 1024) return f(b / (1024 * 1024 * 1024), b >= 1024 * 1024 * 1024 * 100 ? 0 : 1) + "G"
  if (b >= 1024 * 1024) return f(b / (1024 * 1024), b >= 1024 * 1024 * 100 ? 0 : 1) + "M"
  if (b >= 1024) return f(b / 1024, 0) + "K"
  return f(b, 0)
}

function formatPercent(value, fmt) {
  if (value === null || value === undefined || !isFinite(value)) return "—"
  return numberFormatter(fmt)(value, 0) + "%"
}

function formatTemp(celsius, fmt) {
  if (celsius === null || celsius === undefined || !isFinite(celsius)) return "—"
  return numberFormatter(fmt)(celsius, 0) + "°C"
}

// MiB → compact GiB label for VRAM rows ("7.8 GB").
function formatMb(mib, fmt) {
  if (mib === null || mib === undefined || !isFinite(mib)) return "—"
  return formatBytes(mib * 1024 * 1024, fmt)
}

// ------------------------------------------------------------ thresholds

// 0 = normal, 1 = warning, 2 = critical. null/undefined never escalate.
function levelFor(value, warn, crit) {
  if (value === null || value === undefined || !isFinite(value)) return 0
  if (value >= crit) return 2
  if (value >= warn) return 1
  return 0
}

// CPU ≥80/95, RAM ≥85/95 (omwatch brief); temp ≥75/90°C and GPU util ≥75/90
// ported from uBTEMP/uBSYS.
function cpuLevel(usage) { return levelFor(usage, 80, 95) }
function memLevel(percent) { return levelFor(percent, 85, 95) }
function tempLevel(celsius) { return levelFor(celsius, 75, 90) }
function gpuLevel(util) { return levelFor(util, 75, 90) }

// ----------------------------------------------------------------- colors

function hexToRgb(value) {
  var s = String(value || "")
  if (s.charAt(0) === "#") s = s.slice(1)
  if (s.length === 3) s = s.charAt(0) + s.charAt(0) + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2)
  // QML color.toString() is "#aarrggbb"; drop the alpha.
  if (s.length === 8 && /^[0-9a-fA-F]{8}$/.test(s)) s = s.slice(2)
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return null
  return {
    r: parseInt(s.slice(0, 2), 16),
    g: parseInt(s.slice(2, 4), 16),
    b: parseInt(s.slice(4, 6), 16)
  }
}

function rgbToHex(rgb) {
  if (!rgb) return "#000000"
  var h = function(v) {
    var s = Math.round(Math.max(0, Math.min(255, v))).toString(16)
    return s.length === 1 ? "0" + s : s
  }
  return "#" + h(rgb.r) + h(rgb.g) + h(rgb.b)
}

// Linear mix of two colors, t = 0 → a, t = 1 → b. Pure string math so the
// node tests can drive it; QML happily assigns the returned "#rrggbb".
function blendHex(a, b, t) {
  var ca = hexToRgb(a)
  var cb = hexToRgb(b)
  if (!ca || !cb) return ca ? rgbToHex(ca) : (cb ? rgbToHex(cb) : "#000000")
  var f = Math.max(0, Math.min(1, t))
  return rgbToHex({
    r: ca.r + (cb.r - ca.r) * f,
    g: ca.g + (cb.g - ca.g) * f,
    b: ca.b + (cb.b - ca.b) * f
  })
}

// Theme mapping for a threshold level: normal text, warning as the theme's
// error color eased toward the text color, critical as the error color.
function colorForLevel(level, foregroundHex, errorHex) {
  if (level === 2) return errorHex
  if (level === 1) return blendHex(errorHex, foregroundHex, 0.45)
  return foregroundHex
}

// ------------------------------------------------------------ label builders

// The scalar a metric is summarized by — the number the bar shows and the
// history graph tracks. null until a real reading exists.
function primaryValue(metric, data) {
  if (!data) return null
  if (metric === "cpu") return data.usage === undefined ? null : data.usage
  if (metric === "memory") return data.percent === undefined ? null : data.percent
  if (metric === "gpu") {
    var gpus = data.gpus || []
    var max = null
    for (var i = 0; i < gpus.length; i++) {
      if (gpus[i].util !== null && (max === null || gpus[i].util > max)) max = gpus[i].util
    }
    return max
  }
  if (metric === "disk") return (data.readRate || 0) + (data.writeRate || 0)
  if (metric === "net") return (data.rxRate || 0) + (data.txRate || 0)
  if (metric === "temp") return maxTemp(data.groups || [])
  return null
}

// Threshold level of a metric's primary value, for coloring.
function metricLevel(metric, data) {
  var value = primaryValue(metric, data)
  if (metric === "temp") return tempLevel(value)
  if (metric === "memory") return memLevel(value)
  if (metric === "gpu") return gpuLevel(value)
  if (metric === "cpu") return cpuLevel(value)
  return 0
}

if (typeof module !== "undefined") {
  module.exports = {
    SECTOR_SIZE: SECTOR_SIZE,
    HISTORY: HISTORY,
    METRICS: METRICS,
    GLYPHS: GLYPHS,
    normalizeMetric: normalizeMetric,
    metricGlyph: metricGlyph,
    optionalNumber: optionalNumber,
    clampPercent: clampPercent,
    round: round,
    parseCpuStat: parseCpuStat,
    parseLoadavg: parseLoadavg,
    parseMeminfo: parseMeminfo,
    isWholeDisk: isWholeDisk,
    parseDiskstats: parseDiskstats,
    isMonitoredInterface: isMonitoredInterface,
    parseNetDev: parseNetDev,
    parseBridgeMasters: parseBridgeMasters,
    parseNvidiaSmi: parseNvidiaSmi,
    parseAmdCardPaths: parseAmdCardPaths,
    buildAmdCatPlan: buildAmdCatPlan,
    parseAmdReads: parseAmdReads,
    chipType: chipType,
    parseSensorsJson: parseSensorsJson,
    hwmonName: hwmonName,
    displayName: displayName,
    displayLabel: displayLabel,
    parseFanNames: parseFanNames,
    fanTitle: fanTitle,
    parseHwmonPwm: parseHwmonPwm,
    applyHwmonPwm: applyHwmonPwm,
    parseNvidiaTemp: parseNvidiaTemp,
    parseArecaHw: parseArecaHw,
    mergeGroups: mergeGroups,
    maxTemp: maxTemp,
    avgTemp: avgTemp,
    raidTemp: raidTemp,
    FAN_MIN_PERCENT: FAN_MIN_PERCENT,
    fanPercent: fanPercent,
    fanFloor: fanFloor,
    fanDuty: fanDuty,
    formatRate: formatRate,
    formatBytes: formatBytes,
    compactRate: compactRate,
    formatPercent: formatPercent,
    formatTemp: formatTemp,
    formatMb: formatMb,
    levelFor: levelFor,
    cpuLevel: cpuLevel,
    memLevel: memLevel,
    tempLevel: tempLevel,
    gpuLevel: gpuLevel,
    hexToRgb: hexToRgb,
    rgbToHex: rgbToHex,
    blendHex: blendHex,
    colorForLevel: colorForLevel,
    primaryValue: primaryValue,
    metricLevel: metricLevel
  }
}
