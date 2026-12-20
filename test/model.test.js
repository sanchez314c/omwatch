// omwatch Model.js tests — plain node asserts, no framework:
//
//   node test/model.test.js
//
// Every parser runs against fixture strings of real /proc, sysfs-find, and
// nvidia-smi/lm_sensors output, including the edge cases each source is
// known for (short /proc/stat lines, partitions in /proc/diskstats, counter
// resets, "[N/A]" CSV fields, lm_sensors' bogus 65261.85°C maxima).

const assert = require("node:assert/strict")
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

// A real /proc/stat shape: aggregate plus per-cpu lines, ten fields on
// modern kernels (user nice system idle iowait irq softirq steal guest
// guest_nice — the last two are not counted).
const PROC_STAT_A =
  "cpu  1381655 1482 189555 8855754 1034583 21279 16753 0 759712 0\n" +
  "cpu0 40477 46 7743 461816 48334 781 6939 0 15213 0\n" +
  "cpu1 41000 40 7800 451000 40000 700 6800 0 15000 0\n" +
  "intr 1 2 3\n" +
  "ctxt 123456\n" +
  "proc /proc/stat 0 0 0 0\n"

// Hand-built second reading where the aggregate is exactly 25% busy and
// cpu0 is fully idle between the two reads.
const PROC_STAT_DELTAS_PREV =
  "cpu  100 0 100 300 0 0 0 0\n" +
  "cpu0 10 0 10 30 0 0 0 0\n"
const PROC_STAT_DELTAS_CUR =
  "cpu  200 0 100 600 0 0 0 0\n" +
  "cpu0 10 0 10 70 0 0 0 0\n"

// Short lines: kernels can expose fewer fields; a cpu line under five
// fields cannot be read and must be skipped without breaking the rest.
const PROC_STAT_SHORT =
  "cpu  100 0 100 300\n" +
  "cpu0 1 2 3\n" +
  "cpu1 5 0 5 10 0 0 0 0\n"

const PROC_LOADAVG = "0.42 0.35 0.30 1/1234 5678\n"

// A real /proc/meminfo (128 GB machine with a big zswap partition).
const PROC_MEMINFO = [
  "MemTotal:       131562260 kB",
  "MemFree:        59848644 kB",
  "MemAvailable:   84222736 kB",
  "Buffers:          480968 kB",
  "Cached:         18990056 kB",
  "SwapCached:            0 kB",
  "SwapTotal:      147919080 kB",
  "SwapFree:       147919080 kB",
  "Zswap:                 0 kB"
].join("\n") + "\n"

// A /proc/meminfo from a kernel without MemAvailable (very old or minimal
// VMs): used falls back to MemFree.
const PROC_MEMINFO_NO_AVAILABLE = [
  "MemTotal: 1000 kB",
  "MemFree: 250 kB",
  "Buffers: 10 kB",
  "Cached: 100 kB",
  "SwapTotal: 0 kB",
  "SwapFree: 0 kB"
].join("\n") + "\n"

// A real /proc/diskstats shape: whole disks, partitions, loop devices,
// device-mapper, and NVMe namespaces side by side.
const PROC_DISKSTATS = [
  "   8       0 sda 463 0 28188 245 0 0 0 0 0 122 245 0 0 0 0 0 0",
  "   8       1 sda1 85 0 5896 29 0 0 0 0 0 24 29 0 0 0 0 0 0",
  "   8       2 sda2 68 0 3816 40 0 0 0 0 0 22 40 0 0 0 0 0 0",
  " 259       0 nvme0n1 1234 5 98765 432 678 0 87654 321 0 555 666 0 0 0 0 0",
  " 259       1 nvme0n1p1 100 0 5000 50 60 0 6000 60 0 55 66 0 0 0 0 0",
  " 259       2 nvme0n1p2 100 0 5000 50 60 0 6000 60 0 55 66 0 0 0 0 0",
  "   7       0 loop0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0",
  "   7      12 loop12 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0",
  " 252       0 dm-0 500 0 40000 400 500 0 42000 410 0 300 300 0 0 0 0 0",
  "   9       0 md0 100 0 8000 80 100 0 9000 90 0 90 90 0 0 0 0 0"
].join("\n") + "\n"

// Delta pair for rates: sda advanced by 100 read sectors and 100 write
// sectors over 2 seconds → 25600 B/s each way.
const DISK_DELTAS_PREV = "   8       0 sda 463 0 1000 245 0 0 500 0 0 122 245 0 0 0 0 0 0"
const DISK_DELTAS_CUR = "   8       0 sda 463 0 1100 245 0 0 600 0 0 122 245 0 0 0 0 0 0"
// Counter reset: the device reattached and counters went backwards.
const DISK_RESET_CUR = "   8       0 sda 463 0 5 245 0 0 5 0 0 122 245 0 0 0 0 0 0"

// A real /proc/net/dev (header pair, loopback, physical, virtuals, a tap).
const PROC_NET_DEV = [
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
  "    lo:  260738    2512    0    0    0     0          0         0   260738    2512    0    0    0     0       0          0",
  "enp0s31f6: 197810063  238533    0 13888    0     0          0      1916 74152961  172669    0    0    0     0       0          0",
  "  docker0:  391206    1909    0    0    0     0          0      1665     6677      36    0    7    0     0       0          0",
  " virbr0:  391206    1909    0    0    0     0          0      1665     6677      36    0    7    0     0       0          0",
  " vethabc123:  100 2 0 0 0 0 0 0 100 2 0 0 0 0 0 0",
  "  vnet1: 100000 500 0 0 0 0 0 0 50000 300 0 0 0 0 0 0",
  " tun0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0"
].join("\n") + "\n"

const NET_DELTAS_PREV = [
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
  "enp0s31f6: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0",
  "  vnet1: 100000 500 0 0 0 0 0 0 50000 300 0 0 0 0 0 0"
].join("\n") + "\n"
const NET_DELTAS_CUR = [
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
  "enp0s31f6: 3000 2 0 0 0 0 0 0 6000 2 0 0 0 0 0 0",
  "  vnet1: 104000 510 0 0 0 0 0 0 56000 310 0 0 0 0 0 0"
].join("\n") + "\n"

// find -L /sys/class/net -maxdepth 2 -name master (stderr loop warnings
// never reach stdout; paths alone come through).
const NET_MASTER_FIND = [
  "/sys/class/net/vnet1/master",
  "/sys/class/net/vnet2/master"
].join("\n") + "\n"

const NVIDIA_SMI_SINGLE =
  "0, NVIDIA GeForce RTX 3090, 0, 18, 24576, 37, 33.55\n"

const NVIDIA_SMI_MULTI = [
  "0, NVIDIA GeForce RTX 3090, 37, 4000, 24576, 45, 120.5",
  "1, NVIDIA GeForce RTX 3090, [N/A], 0, 24576, [N/A], [Not Supported]"
].join("\n") + "\n"

// find -L /sys/class/drm output: an AMD card with every file, its renderD
// twin (same GPU), and an unrelated connector path that must be ignored.
const DRM_FIND = [
  "/sys/class/drm/card2/device/gpu_busy_percent",
  "/sys/class/drm/card2/device/mem_info_vram_used",
  "/sys/class/drm/card2/device/mem_info_vram_total",
  "/sys/class/drm/card2/device/hwmon/hwmon3/temp1_input",
  "/sys/class/drm/card2/device/hwmon/hwmon3/power1_average",
  "/sys/class/drm/renderD129/device/gpu_busy_percent",
  "/sys/class/drm/card2-DP-4/enable",
  "/sys/class/drm/card1/device/uevent"
].join("\n") + "\n"

// Trimmed from a real `sensors -j`: cpu chip, two nvme chips (one reporting
// the famous 65261.85 max), an amdgpu chip with fan/power/pwm readings, and
// a chip with no temperature features at all (dropped entirely). The
// amdgpu's fan1/pwm1 shapes are the live box's: fan RPM under `fan1`, the
// raw duty and driver mode under the separate `pwm1` feature.
const SENSORS_JSON = JSON.stringify({
  "coretemp-isa-0000": {
    "Adapter": "ISA adapter",
    "Package id 0": { "temp1_input": 50.0, "temp1_max": 88.0, "temp1_crit": 98.0, "temp1_crit_alarm": 0.0 },
    "Core 0": { "temp2_input": 42.0, "temp2_max": 88.0, "temp2_crit": 98.0 },
    "Core 1": { "temp3_input": 46.0 }
  },
  "nvme-pci-0500": {
    "Adapter": "PCI adapter",
    "Composite": { "temp1_input": 50.85, "temp1_max": 65261.85, "temp1_min": -273.15, "temp1_crit": 84.85 },
    "Sensor 2": { "temp3_input": 58.85, "temp3_max": 65261.85 }
  },
  "amdgpu-pci-6500": {
    "Adapter": "PCI adapter",
    "vddgfx": { "in0_input": 0.95 },
    "fan1": { "fan1_input": 818.0, "fan1_min": 0.0, "fan1_max": 3200.0, "fan1_target": 1300.0 },
    "edge": { "temp1_input": 57.0, "temp1_crit": 94.0, "temp1_crit_hyst": -273.15 },
    "PPT": { "power1_input": 34.105, "power1_cap": 155.0 },
    "pwm1": { "pwm1": 110.0, "pwm1_enable": 2.0, "pwm1_mode": 0.0 }
  },
  "somefan-isa-0000": {
    "Adapter": "ISA adapter",
    "fan1": { "fan1_input": 1200 }
  }
})

// A chip whose fan reads 0 RPM: a real, spinning-down-to-zero reading that
// must survive into the fans array.
const SENSORS_JSON_ZERO_FAN = JSON.stringify({
  "somefan-isa-0400": {
    "Adapter": "ISA adapter",
    "fan1": { "fan1_input": 0 },
    "tz": { "temp1_input": 45.0 }
  }
})

// `nvidia-smi --query-gpu=name,temperature.gpu,fan.speed
// --format=csv,noheader,nounits` on the live box.
const NVIDIA_TEMP_SMI = "NVIDIA GeForce RTX 3090, 33.44, 30\n"
const NVIDIA_TEMP_SMI_NO_FAN = "NVIDIA GeForce RTX 3090, 41.0, [N/A]\n"

// Real arcctl "hw info" output: temps, the controller fan at 0 RPM, voltage
// lines, and the banner/status noise around them. The fan line may be
// missing entirely (ARECA_HW_NO_FAN) and the parser must not invent one.
const ARECA_HW = [
  "Copyright (c) 2004-2018 Areca, Inc. All Rights Reserved.",
  " S  #   Name       Type             Interface",
  "==================================================",
  "[*] 1   ARC-1882   Raid Controller  PCI",
  "==================================================",
  "CLI> The Hardware Monitor Information",
  "=====================================================",
  "[Controller H/W Monitor]",
  "  CPU Temperature                  : 76 C",
  "  Controller Temp.                 : 49 C",
  "  CPU Fan                          : 0 RPM",
  "  12V                              : 12.099 V",
  "  5V                               : 5.080 V",
  "  3.3V                             : 3.296 V",
  "  IO Voltage +1.8V                 : 1.840 V",
  "  DDR3       +1.5V                 : 1.536 V",
  "  CPU VCore  +1.0V                 : 1.040 V",
  "  Analog     +1.0V                 : 1.040 V",
  "  DDR3      +0.75V                 : 0.768 V",
  "  Battery Status                   : Not Installed",
  "=====================================================",
  "GuiErrMsg<0x00>: Success.",
  ""
].join("\n")

const ARECA_HW_NO_FAN = ARECA_HW
  .split("\n")
  .filter(line => line.indexOf("CPU Fan") === -1)
  .join("\n")

// ---------------------------------------------------------------- metrics

test("metrics normalize, with the bad ones falling back to cpu", () => {
  for (const metric of M.METRICS) assert.equal(M.normalizeMetric(metric), metric)
  assert.equal(M.normalizeMetric("  CPU "), "cpu")
  assert.equal(M.normalizeMetric("bogus"), "cpu")
  assert.equal(M.normalizeMetric(undefined), "cpu")
  assert.equal(M.normalizeMetric(null), "cpu")
})

test("each metric has a glyph from the nerd font", () => {
  for (const metric of M.METRICS) {
    const glyph = M.metricGlyph(metric)
    assert.equal(glyph.length, 1)
    const code = glyph.codePointAt(0)
    assert.ok(code >= 0xe000 && code <= 0xf8ff, `${metric} glyph is not a nerd-font PUA codepoint`)
  }
  assert.equal(M.metricGlyph("bogus"), M.metricGlyph("cpu"))
})

// ------------------------------------------------------------------- CPU

test("first /proc/stat read has counters but no usage yet", () => {
  const first = M.parseCpuStat(PROC_STAT_A, null)
  assert.equal(first.usage, null)
  assert.equal(first.cores.length, 2)
  assert.equal(first.cores[0].id, 0)
  assert.equal(first.cores[0].usage, null)
  // Aggregate totals: 1381655+1482+189555+8855754+1034583+21279+16753+0
  assert.equal(first.next.cpu.total, 1381655 + 1482 + 189555 + 8855754 + 1034583 + 21279 + 16753 + 0)
  assert.equal(first.next.cpu.idle, 8855754 + 1034583)
})

test("cpu usage is the non-idle share of the delta, per core", () => {
  const first = M.parseCpuStat(PROC_STAT_DELTAS_PREV, null)
  const second = M.parseCpuStat(PROC_STAT_DELTAS_CUR, first.next)
  // total 500→900 (Δ400), idle 300→600 (Δ300): 25% busy.
  assert.equal(second.usage, 25)
  // cpu0 total 50→90 (Δ40), idle 30→70 (Δ40): idle throughout.
  assert.equal(second.cores[0].usage, 0)
})

test("iowait counts as idle, matching uBCPU", () => {
  const prev = "cpu  0 0 0 100 100 0 0 0\n" // idle 100, iowait 100 → idle 200, total 200
  const cur = "cpu  0 0 0 200 200 0 0 0\n"  // idle 400 → idleAll 400, total 400
  const second = M.parseCpuStat(cur, M.parseCpuStat(prev, null).next)
  // Δtotal 200, Δidle 200 → 0% busy.
  assert.equal(second.usage, 0)
})

test("short or malformed cpu lines are skipped, not fatal", () => {
  const parsed = M.parseCpuStat(PROC_STAT_SHORT, null)
  assert.equal(parsed.usage, null) // aggregate line is fine (4 fields + name)
  assert.equal(parsed.cores.length, 1) // cpu0 had too few fields
  assert.equal(parsed.cores[0].id, 1)
  assert.ok(parsed.next[1])
})

test("load average parses three numbers", () => {
  assert.deepEqual(M.parseLoadavg(PROC_LOADAVG), [0.42, 0.35, 0.30])
  assert.equal(M.parseLoadavg(""), null)
  assert.equal(M.parseLoadavg("0.4 garbage"), null)
})

// ---------------------------------------------------------------- memory

test("meminfo: used is total minus available, swap tracked separately", () => {
  const mem = M.parseMeminfo(PROC_MEMINFO)
  const totalKb = 131562260
  const availableKb = 84222736
  assert.equal(mem.total, totalKb * 1024)
  assert.equal(mem.available, availableKb * 1024)
  assert.equal(mem.used, (totalKb - availableKb) * 1024)
  assert.equal(mem.cached, (18990056 + 480968) * 1024)
  assert.equal(mem.buffers, 480968 * 1024)
  assert.equal(mem.swapTotal, 147919080 * 1024)
  assert.equal(mem.swapUsed, 0)
  const expectedPercent = (totalKb - availableKb) / totalKb * 100
  assert.ok(Math.abs(mem.percent - expectedPercent) < 1e-9)
  assert.equal(mem.swapPercent, 0)
})

test("meminfo without MemAvailable falls back to MemFree", () => {
  const mem = M.parseMeminfo(PROC_MEMINFO_NO_AVAILABLE)
  assert.equal(mem.available, 250 * 1024)
  assert.equal(mem.used, 750 * 1024)
  assert.equal(mem.percent, 75)
  assert.equal(mem.swapPercent, null) // no swap on this machine
})

test("meminfo with no total is unusable rather than nonsense", () => {
  const mem = M.parseMeminfo("MemFree: 10 kB\n")
  assert.equal(mem.total, 0)
  assert.equal(mem.percent, null)
})

// ------------------------------------------------------------------ disk

test("whole-disk filter: partitions and virtual devices drop out", () => {
  const keep = ["sda", "sdb", "sdaa", "nvme0n1", "nvme1n1", "dm-0", "dm-9", "md0", "mmcblk0", "vda", "xvdb", "sr0", "nbd0", "hda"]
  const drop = ["sda1", "sda12", "sdb2", "sdaa3", "nvme0n1p1", "nvme0n1p12", "loop0", "loop12", "ram0", "ram19", "zram0", "md0p1", "mmcblk0p1", "mmcblk0p2", "mmcblk0boot0", "vda1", "xvdb2", "nbd0p1", "fd0"]
  for (const device of keep) assert.ok(M.isWholeDisk(device), `${device} should be kept`)
  for (const device of drop) assert.ok(!M.isWholeDisk(device), `${device} should be dropped`)
})

test("diskstats: only whole devices survive, sorted, with byte totals", () => {
  const first = M.parseDiskstats(PROC_DISKSTATS, null, 0)
  assert.deepEqual(first.devices.map(d => d.device), ["dm-0", "md0", "nvme0n1", "sda"])
  const sda = first.devices.find(d => d.device === "sda")
  assert.equal(sda.readBytes, 28188 * M.SECTOR_SIZE)
  assert.equal(sda.writeBytes, 0) // sda's writes_completed is 0 with merged writes only
  const nvme = first.devices.find(d => d.device === "nvme0n1")
  assert.equal(nvme.readBytes, 98765 * M.SECTOR_SIZE)
  assert.equal(nvme.writeBytes, 87654 * M.SECTOR_SIZE)
  // No previous counters yet: rates are zero, not garbage.
  assert.equal(sda.readRate, 0)
  assert.equal(first.readRate, 0)
})

test("disk rates come from sector deltas over elapsed time", () => {
  const first = M.parseDiskstats(DISK_DELTAS_PREV, null, 0)
  const second = M.parseDiskstats(DISK_DELTAS_CUR, first.next, 2)
  const sda = second.devices.find(d => d.device === "sda")
  // 100 sectors = 51200 bytes over 2 seconds.
  assert.equal(sda.readRate, 25600)
  assert.equal(sda.writeRate, 25600)
  assert.equal(second.readRate, 25600)
  assert.equal(second.writeRate, 25600)
})

test("disk counter resets clamp to zero instead of going negative", () => {
  const first = M.parseDiskstats(DISK_DELTAS_PREV, null, 0)
  const reset = M.parseDiskstats(DISK_RESET_CUR, first.next, 2)
  const sda = reset.devices.find(d => d.device === "sda")
  assert.equal(sda.readRate, 0)
  assert.equal(sda.writeRate, 0)
  // The new counters become the baseline for the next read.
  assert.equal(reset.next.sda.read, 5 * M.SECTOR_SIZE)
})

// ------------------------------------------------------------------- net

test("interface filter: loopback and virtuals drop out", () => {
  const keep = ["enp0s31f6", "eth0", "ens9", "wlan0", "wlp3s0", "wls1", "br0", "tailscale0", "wg0", "vnet1", "enxdeadbeef"]
  const drop = ["lo", "docker0", "docker_gwbridge", "vethabc123", "virbr0", "virbr0-nic", "br-abc123", "vboxnet0", "vmnet1", "tun0", "tap0"]
  for (const iface of keep) assert.ok(M.isMonitoredInterface(iface), `${iface} should be kept`)
  for (const iface of drop) assert.ok(!M.isMonitoredInterface(iface), `${iface} should be dropped`)
})

test("netdev: skips headers, loopback, virtuals, and never-used interfaces", () => {
  const first = M.parseNetDev(PROC_NET_DEV, null, 0, [])
  assert.deepEqual(first.interfaces.map(i => i.name), ["enp0s31f6", "vnet1"])
  const enp = first.interfaces[0]
  assert.equal(enp.rx, 197810063)
  assert.equal(enp.tx, 74152961)
  assert.equal(enp.rxRate, 0)
})

test("net rates come from counter deltas; bridge members sit out the totals", () => {
  const first = M.parseNetDev(NET_DELTAS_PREV, null, 0, [])
  const second = M.parseNetDev(NET_DELTAS_CUR, first.next, 2, ["vnet1"])
  const enp = second.interfaces.find(i => i.name === "enp0s31f6")
  const vnet = second.interfaces.find(i => i.name === "vnet1")
  assert.equal(enp.rxRate, 1000)
  assert.equal(enp.txRate, 2000)
  assert.equal(vnet.bridge, true)
  assert.equal(vnet.rxRate, 2000)
  // vnet1's 2 KB/s down and 3 KB/s up are counted through its bridge only.
  assert.equal(second.rxRate, 1000)
  assert.equal(second.txRate, 2000)
  // Without the bridge hint, its traffic would count.
  const unbridged = M.parseNetDev(NET_DELTAS_CUR, first.next, 2, [])
  assert.equal(unbridged.rxRate, 3000)
})

test("bridge members parse from the sysfs find output", () => {
  assert.deepEqual(M.parseBridgeMasters(NET_MASTER_FIND), ["vnet1", "vnet2"])
  assert.deepEqual(M.parseBridgeMasters(""), [])
  assert.deepEqual(M.parseBridgeMasters("find: warning: something\n"), [])
})

// ------------------------------------------------------------------- GPU

test("nvidia-smi: one row per GPU, CSV fields mapped by position from the end", () => {
  const gpus = M.parseNvidiaSmi(NVIDIA_SMI_SINGLE)
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].vendor, "nvidia")
  assert.equal(gpus[0].name, "NVIDIA GeForce RTX 3090")
  assert.equal(gpus[0].util, 0)
  assert.equal(gpus[0].memUsedMb, 18)
  assert.equal(gpus[0].memTotalMb, 24576)
  assert.equal(gpus[0].tempC, 37)
  assert.equal(gpus[0].powerW, 33.55)
})

test("nvidia-smi: unsupported readings are null, not numbers", () => {
  const gpus = M.parseNvidiaSmi(NVIDIA_SMI_MULTI)
  assert.equal(gpus.length, 2)
  assert.equal(gpus[1].util, null)
  assert.equal(gpus[1].tempC, null)
  assert.equal(gpus[1].powerW, null)
  assert.equal(gpus[1].memUsedMb, 0)
})

test("nvidia-smi: commas inside names and junk lines survive", () => {
  const gpus = M.parseNvidiaSmi('0, NVIDIA Tesla, Test Edition, 5, 1, 2, 30, 10.0\nnot a gpu line\n\n')
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].name, "NVIDIA Tesla, Test Edition")
  assert.equal(gpus[0].util, 5)
  assert.deepEqual(M.parseNvidiaSmi(""), [])
  assert.deepEqual(M.parseNvidiaSmi("GPU zap\n"), [])
})

test("drm find output becomes one card with its files, renderD dropped", () => {
  const cards = M.parseAmdCardPaths(DRM_FIND)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].card, "card2")
  assert.deepEqual(Object.keys(cards[0].files).sort(),
    ["busy", "power", "temp", "vramTotal", "vramUsed"])
})

test("amd cat plan and reads round-trip: percent, bytes, millidegrees, microwatts", () => {
  const cards = M.parseAmdCardPaths(DRM_FIND)
  const plan = M.buildAmdCatPlan(cards)
  assert.equal(plan.argv.length, 5)
  assert.equal(plan.argv[0], "/sys/class/drm/card2/device/gpu_busy_percent")
  assert.deepEqual(plan.slots.map(s => s.key), ["busy", "vramUsed", "vramTotal", "temp", "power"])

  const stdout = ["4", "17179869184", "34359738368", "57000", "34105000"].join("\n") + "\n"
  const gpus = M.parseAmdReads(plan, stdout)
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].vendor, "sysfs")
  assert.equal(gpus[0].name, "card2")
  assert.equal(gpus[0].util, 4)
  assert.equal(gpus[0].memUsedMb, 16384)
  assert.equal(gpus[0].memTotalMb, 32768)
  assert.equal(gpus[0].tempC, 57)
  assert.equal(Math.round(gpus[0].powerW * 1000) / 1000, 34.105)
})

test("amd reads with a vanished file return null so the last sample survives", () => {
  const cards = M.parseAmdCardPaths(DRM_FIND)
  const plan = M.buildAmdCatPlan(cards)
  assert.equal(M.parseAmdReads(plan, "4\n17179869184\n"), null) // too few lines
  assert.equal(M.parseAmdReads(plan, "4\n1\n2\n3\n4\n5\n"), null) // too many
})

test("a card with only some files still reads what it has", () => {
  const cards = M.parseAmdCardPaths("/sys/class/drm/card3/device/gpu_busy_percent\n/sys/class/drm/card3/device/mem_info_vram_total\n")
  const plan = M.buildAmdCatPlan(cards)
  const gpus = M.parseAmdReads(plan, "12\n8589934592\n")
  assert.equal(gpus.length, 1)
  assert.equal(gpus[0].util, 12)
  assert.equal(gpus[0].memUsedMb, null)
  assert.equal(gpus[0].memTotalMb, 8192)
  assert.equal(gpus[0].tempC, null)
})

// ------------------------------------------------------------------ temps

test("chips group into uBTEMP's display types", () => {
  assert.equal(M.chipType("coretemp-isa-0000"), "cpu")
  assert.equal(M.chipType("k10temp-pci-00c3"), "cpu")
  assert.equal(M.chipType("zenpower_pm"), "cpu")
  assert.equal(M.chipType("amdgpu-pci-6500"), "gpu")
  assert.equal(M.chipType("nouveau-pci-0300"), "gpu")
  assert.equal(M.chipType("nvme-pci-0500"), "nvme")
  assert.equal(M.chipType("drivetemp-scsi-1-0"), "disk")
  assert.equal(M.chipType("acpitz-acpi-0"), "other")
})

test("sensors -j parses into grouped chips with sane thresholds only", () => {
  const groups = M.parseSensorsJson(SENSORS_JSON)
  assert.deepEqual(groups.map(g => g.chip), ["coretemp-isa-0000", "amdgpu-pci-6500", "nvme-pci-0500"])

  const cpu = groups[0]
  assert.equal(cpu.type, "cpu")
  assert.equal(cpu.adapter, "ISA adapter")
  assert.equal(cpu.entries.length, 3)
  assert.deepEqual(cpu.entries.map(e => e.label), ["Core 0", "Core 1", "Package id 0"])
  const pkg = cpu.entries.find(e => e.label === "Package id 0")
  assert.equal(pkg.temp, 50)
  assert.equal(pkg.max, 88)
  assert.equal(pkg.crit, 98)

  // The nvme chip's 65261.85 "max" is dropped; its real crit stays.
  const nvme = groups[2]
  const composite = nvme.entries.find(e => e.label === "Composite")
  assert.equal(composite.max, null)
  assert.equal(composite.crit, 84.85)

  // The amdgpu chip keeps only its temperature feature; the fan/power-only
  // chip is gone entirely.
  const amdgpu = groups[1]
  assert.equal(amdgpu.entries.length, 1)
  assert.equal(amdgpu.entries[0].label, "edge")
  assert.equal(amdgpu.entries[0].crit, 94)
  assert.equal(amdgpu.entries[0].max, null)
})

test("sensors -j: broken json and no-chip output yield null/empty", () => {
  assert.equal(M.parseSensorsJson("{not json"), null)
  assert.deepEqual(M.parseSensorsJson("{}"), [])
  assert.equal(M.parseSensorsJson("null"), null)
  // Out-of-range readings are dropped as uBTEMP dropped them.
  const wonky = JSON.stringify({ "weird-isa-0000": { "Adapter": "x", "t1": { "temp1_input": 5000 }, "t2": { "temp1_input": -900 } } })
  assert.deepEqual(M.parseSensorsJson(wonky), [])
})

test("max temp finds the hottest reading anywhere", () => {
  const groups = M.parseSensorsJson(SENSORS_JSON)
  assert.equal(M.maxTemp(groups), 58.85)
  assert.equal(M.maxTemp([]), null)
  assert.equal(M.maxTemp(null), null)
})

// ------------------------------------------------------- fans and merging

test("sensors fans extract with their pwm paired by number", () => {
  const groups = M.parseSensorsJson(SENSORS_JSON)
  const amdgpu = groups.find(g => g.chip === "amdgpu-pci-6500")
  assert.equal(amdgpu.fans.length, 1)
  assert.deepEqual(amdgpu.fans[0], {
    label: "fan1",
    rpm: 818,
    pwm: 110,
    pwmEnable: 2,
    controllable: true,
    hwmon: "amdgpu",
    pwmName: "pwm1"
  })
  // Chips without fans get an empty array; the fan-only chip stays dropped.
  assert.deepEqual(groups.find(g => g.chip === "coretemp-isa-0000").fans, [])
  assert.equal(groups.find(g => g.chip === "somefan-isa-0000"), undefined)
})

test("a fan reading 0 rpm is kept, and pwm-less fans are display-only", () => {
  const groups = M.parseSensorsJson(SENSORS_JSON_ZERO_FAN)
  assert.equal(groups.length, 1)
  const [fan] = groups[0].fans
  assert.equal(fan.rpm, 0)
  assert.equal(fan.pwm, null)
  assert.equal(fan.pwmEnable, null)
  assert.equal(fan.controllable, false)
  assert.equal(fan.hwmon, "somefan")
  assert.equal(fan.pwmName, null)
})

test("pwm duty converts to percent, floored requests never go under 20%", () => {
  assert.equal(M.fanPercent(0), 0)
  assert.equal(M.fanPercent(255), 100)
  assert.equal(Math.round(M.fanPercent(110) * 100) / 100, 43.14)
  assert.equal(M.fanPercent(null), null)
  // The floor: 20% of 255 = 51 raw, the smallest value the panel sends.
  assert.equal(M.fanFloor(0), 20)
  assert.equal(M.fanFloor(19.9), 20)
  assert.equal(M.fanFloor(20), 20)
  assert.equal(M.fanFloor(55), 55)
  assert.equal(M.fanFloor(150), 100)
  assert.equal(M.fanFloor("bogus"), null)
  assert.equal(M.fanDuty(0), 51)
  assert.equal(M.fanDuty(19.9), 51)
  assert.equal(M.fanDuty(20), 51)
  assert.equal(M.fanDuty(100), 255)
  assert.equal(M.fanDuty(null), null)
})

test("nvidia-smi temp output becomes one gpu group with a percent fan", () => {
  const group = M.parseNvidiaTemp(NVIDIA_TEMP_SMI)
  assert.deepEqual(group.chip, "NVIDIA")
  assert.equal(group.adapter, "NVIDIA")
  assert.equal(group.type, "gpu")
  assert.deepEqual(group.entries, [{ label: "GPU", temp: 33.44 }])
  assert.deepEqual(group.fans, [{ label: "Fan", rpm: null, pwmPercent: 30 }])
  // "[N/A]" fan speed reads as null percent, not a dropped fan.
  const noFan = M.parseNvidiaTemp(NVIDIA_TEMP_SMI_NO_FAN)
  assert.deepEqual(noFan.fans, [{ label: "Fan", rpm: null, pwmPercent: null }])
  // Garbage, empty, and temp-less output return null (a failed sweep).
  assert.equal(M.parseNvidiaTemp(""), null)
  assert.equal(M.parseNvidiaTemp("GPU zap\n"), null)
  assert.equal(M.parseNvidiaTemp("NVIDIA GeForce RTX 3090, [N/A], 30\n"), null)
})

test("arcctl hw info parses temps and the 0 rpm controller fan, tolerating missing lines", () => {
  const group = M.parseArecaHw(ARECA_HW)
  assert.deepEqual(group, {
    chip: "Areca ARC-1882",
    adapter: "RAID controller",
    type: "raid",
    entries: [
      { label: "CPU Temperature", temp: 76 },
      { label: "Controller Temp.", temp: 49 }
    ],
    fans: [{ label: "Controller fan", rpm: 0 }]
  })
  // No fan line: still one group, no invented fan.
  const noFan = M.parseArecaHw(ARECA_HW_NO_FAN)
  assert.deepEqual(noFan.fans, [])
  assert.deepEqual(noFan.entries, group.entries)
  // Nothing readable at all is a failed sweep, not an empty group.
  assert.equal(M.parseArecaHw(""), null)
  assert.equal(M.parseArecaHw("GuiErrMsg<0x00>: Success.\n"), null)
})

test("merged groups order cpu, gpu, raid, nvme and tolerate null sources", () => {
  const sensors = M.parseSensorsJson(SENSORS_JSON)
  const nvidia = M.parseNvidiaTemp(NVIDIA_TEMP_SMI)
  const areca = M.parseArecaHw(ARECA_HW)
  const merged = M.mergeGroups(sensors, nvidia, areca)
  assert.deepEqual(merged.map(g => g.chip), [
    "coretemp-isa-0000",
    "NVIDIA",            // gpu groups sort by chip id within the type
    "amdgpu-pci-6500",
    "Areca ARC-1882",
    "nvme-pci-0500"
  ])
  // Null sources simply sit out; the sensors list itself is not mutated.
  assert.deepEqual(M.mergeGroups(null, nvidia, null), [nvidia])
  assert.deepEqual(M.mergeGroups(sensors, null, areca).map(g => g.type),
    ["cpu", "gpu", "raid", "nvme"])
  assert.deepEqual(M.mergeGroups(null, null, null), [])
  assert.deepEqual(M.mergeGroups([], nvidia, areca).map(g => g.type), ["gpu", "raid"])
})

test("max temp over merged groups includes every source", () => {
  const sensors = M.parseSensorsJson(SENSORS_JSON)
  const nvidia = M.parseNvidiaTemp(NVIDIA_TEMP_SMI)
  const areca = M.parseArecaHw(ARECA_HW)
  // The controller's 76 C outranks the nvme 58.85 and the nvidia 33.44.
  assert.equal(M.maxTemp(M.mergeGroups(sensors, nvidia, areca)), 76)
  assert.equal(M.maxTemp(M.mergeGroups(null, nvidia, null)), 33.44)
})

test("display names map known chips and fall back to the raw id", () => {
  assert.equal(M.displayName("coretemp-isa-0000"), "CPU (coretemp)")
  assert.equal(M.displayName("amdgpu-pci-6500"), "RX 580 (amdgpu)")
  assert.equal(M.displayName("nvme-pci-0800"), "SSD (Samsung 970 EVO, OS)")
  assert.equal(M.displayName("nvme-pci-0500"), "nvme-pci-0500")
  assert.equal(M.displayName("acpitz-acpi-0"), "acpitz-acpi-0")
  // ITE Super I/O ids carry a board suffix: matched by prefix.
  assert.equal(M.displayName("it8686_2005080b-isa-0a40"), "Motherboard (ITE IT8686E)")
  assert.equal(M.displayName("it8792_2005080b-isa-0a60"), "Motherboard EC (ITE IT8792E)")
  assert.equal(M.displayName("it8720-isa-0290"), "Motherboard (ITE Super I/O)")
  assert.equal(M.displayName("nct6775-isa-0290"), "Motherboard (Nuvoton Super I/O)")
  assert.equal(M.chipType("it8686_2005080b-isa-0a40"), "board")
  assert.equal(M.displayLabel("temp3"), "Sensor 3")
  assert.equal(M.displayLabel("Temp 12"), "Sensor 12")
  assert.equal(M.displayLabel("fan1"), "Fan 1")
  assert.equal(M.displayLabel("Package id 0"), "Package id 0")
  assert.equal(M.displayLabel("Composite"), "Composite")
  assert.equal(M.displayName(""), "")
  assert.equal(M.displayName(null), "")
})

test("fan names: user overrides keyed by chip and label, invalid files ignored", () => {
  const names = M.parseFanNames(JSON.stringify({
    "it8686_2005080b-isa-0a40:fan1": "CPU cooler (other)",
    "it8686_2005080b-isa-0a40:fan2": "Crucial 1TB NVMe",
    "it8686_2005080b-isa-0a40:fan3": "Case hub (rear RPM + 3 front)",
    "it8686_2005080b-isa-0a40:fan5": "CPU cooler (rear)",
    "it8792_2005080b-isa-0a60:fan1": "Tesla K80 Nidec",
    "x:fan1": "",
    "y:fan2": 42,
    "z:fan9": "Pump"
  }))
  assert.deepEqual(names, {
    "it8686_2005080b-isa-0a40:fan1": "CPU cooler (other)",
    "it8686_2005080b-isa-0a40:fan2": "Crucial 1TB NVMe",
    "it8686_2005080b-isa-0a40:fan3": "Case hub (rear RPM + 3 front)",
    "it8686_2005080b-isa-0a40:fan5": "CPU cooler (rear)",
    "it8792_2005080b-isa-0a60:fan1": "Tesla K80 Nidec",
    "z:fan9": "Pump"
  })
  assert.deepEqual(M.parseFanNames("not json"), {})
  assert.deepEqual(M.parseFanNames("[1,2]"), {})
  assert.deepEqual(M.parseFanNames(""), {})
  assert.deepEqual(M.parseFanNames(null), {})
  const chip = "it8686_2005080b-isa-0a40"
  assert.equal(M.fanTitle(chip, "fan1", names), "CPU cooler (other)")
  assert.equal(M.fanTitle(chip, "fan2", names), "Crucial 1TB NVMe")
  assert.equal(M.fanTitle(chip, "fan3", names), "Case hub (rear RPM + 3 front)")
  assert.equal(M.fanTitle(chip, "fan5", names), "CPU cooler (rear)")
  assert.equal(M.fanTitle("it8792_2005080b-isa-0a60", "fan1", names), "Tesla K80 Nidec")
  // A channel with no override stays generic.
  assert.equal(M.fanTitle(chip, "fan4", names), "Fan 4")
  assert.equal(M.fanTitle(chip, "fan1", {}), "Fan 1")
  assert.equal(M.fanTitle(chip, "fan1", null), "Fan 1")
  // An override on another chip never leaks into this one.
  assert.equal(M.fanTitle("it8792_2005080b-isa-0a60", "fan3", names), "Fan 3")
  assert.equal(M.fanTitle("amdgpu-pci-6500", "fan1", { "amdgpu-pci-6500:fan1": "RX 580 fan" }), "RX 580 fan")
})

test("hwmon pwm table overrides sensors duty and mode per chip and channel", () => {
  const table = [
    "amdgpu pwm1 124 2",
    "it8686_2005080b pwm1 54 1",
    "it8686_2005080b pwm5 219 1",
    "garbage line",
    "it8686_2005080b pwm9 abc 1",
    ""
  ].join("\n")
  const parsed = M.parseHwmonPwm(table)
  assert.deepEqual(Object.keys(parsed).sort(), ["amdgpu:pwm1", "it8686_2005080b:pwm1", "it8686_2005080b:pwm5"])
  assert.deepEqual(parsed["it8686_2005080b:pwm5"], { pwm: 219, pwmEnable: 1 })
  // No enable column: the mode is unknown, not 0.
  assert.deepEqual(M.parseHwmonPwm("amdgpu pwm1 100")["amdgpu:pwm1"], { pwm: 100, pwmEnable: null })
  assert.deepEqual(M.parseHwmonPwm(""), {})
  assert.deepEqual(M.parseHwmonPwm(null), {})

  const groups = [{
    chip: "it8686_2005080b-isa-0a40", adapter: "", type: "board", entries: [],
    fans: [
      { label: "fan1", rpm: 573, pwm: 27, pwmEnable: 1, controllable: true, hwmon: "it8686_2005080b", pwmName: "pwm1" },
      { label: "fan2", rpm: 0, pwm: 25.5, pwmEnable: 1, controllable: true, hwmon: "it8686_2005080b", pwmName: "pwm2" },
      { label: "fan7", rpm: 0, pwm: null, pwmEnable: null, controllable: false, hwmon: "it8686_2005080b", pwmName: null }
    ]
  }]
  const out = M.applyHwmonPwm(groups, table)
  // The channel with a table line takes the kernel's raw value: 219/255.
  assert.equal(out[0].fans.length, 3)
  assert.equal(out[0].fans[0].pwm, 54)
  assert.ok(Math.abs(M.fanPercent(out[0].fans[0].pwm) - 54 / 255 * 100) < 1e-9)
  // No table line: the sensors value is kept untouched.
  assert.equal(out[0].fans[1].pwm, 25.5)
  assert.equal(out[0].fans[1].pwmEnable, 1)
  // A fan without a pwm name is never matched.
  assert.equal(out[0].fans[2].pwm, null)
  // Source objects are not mutated.
  assert.equal(groups[0].fans[0].pwm, 27)
  assert.deepEqual(M.applyHwmonPwm(null, table), [])
  assert.deepEqual(M.applyHwmonPwm([], table), [])
})

// -------------------------------------------------------------- formatting

test("byte formatting follows the unit ladder and drops decimals over 100", () => {
  assert.equal(M.formatBytes(0), "0 B")
  assert.equal(M.formatBytes(512), "512 B")
  assert.equal(M.formatBytes(1023), "1023 B")
  assert.equal(M.formatBytes(1024), "1 KB")
  assert.equal(M.formatBytes(1024 * 1.5), "1.5 KB")
  assert.equal(M.formatBytes(1024 * 250), "250 KB")
  assert.equal(M.formatBytes(1024 * 1024 * 1.2), "1.2 MB")
  assert.equal(M.formatBytes(1024 * 1024 * 118.4), "118.4 MB")
  assert.equal(M.formatBytes(1024 * 1024 * 118), "118 MB")
  assert.equal(M.formatBytes(1024 * 1024 * 1024 * 2.05), "2.1 GB")
  assert.equal(M.formatBytes(1024 ** 4 * 1.5), "1.5 TB")
  assert.equal(M.formatRate(1024 * 1024 * 3.3), "3.3 MB/s")
})

test("compact rate formatting matches the bar label forms", () => {
  assert.equal(M.compactRate(512), "512")
  assert.equal(M.compactRate(1023), "1023")
  assert.equal(M.compactRate(1024), "1K")
  assert.equal(M.compactRate(80 * 1024), "80K")
  assert.equal(M.compactRate(1.2 * 1024 * 1024), "1.2M")
  assert.equal(M.compactRate(118 * 1024 * 1024), "118M")
  assert.equal(M.compactRate(2.4 * 1024 ** 3), "2.4G")
  assert.equal(M.compactRate(0), "0")
})

test("percent and temp formatting, with an em dash for missing values", () => {
  assert.equal(M.formatPercent(23.4), "23%")
  assert.equal(M.formatPercent(96.6), "97%")
  assert.equal(M.formatPercent(null), "—")
  assert.equal(M.formatTemp(51.9), "52°C")
  assert.equal(M.formatTemp(null), "—")
  assert.equal(M.formatMb(24576), "24 GB")
  assert.equal(M.formatMb(null), "—")
})

test("a locale formatter is honored for every decimal", () => {
  const danish = (value, decimals) => M.round(value, decimals).toFixed(decimals).replace(".", ",")
  assert.equal(M.formatBytes(1024 * 1024 * 1.25, danish), "1,3 MB")
  assert.equal(M.compactRate(1.2 * 1024 * 1024, danish), "1,2M")
  assert.equal(M.formatPercent(23.5, danish), "24%")
  assert.equal(M.formatTemp(52.4, danish), "52°C")
})

// ------------------------------------------------------------- thresholds

test("thresholds: cpu 80/95, memory 85/95, temp 75/90, gpu 75/90", () => {
  assert.equal(M.cpuLevel(79.9), 0)
  assert.equal(M.cpuLevel(80), 1)
  assert.equal(M.cpuLevel(94.9), 1)
  assert.equal(M.cpuLevel(95), 2)
  assert.equal(M.memLevel(84), 0)
  assert.equal(M.memLevel(85), 1)
  assert.equal(M.memLevel(95), 2)
  assert.equal(M.tempLevel(74), 0)
  assert.equal(M.tempLevel(75), 1)
  assert.equal(M.tempLevel(90), 2)
  assert.equal(M.gpuLevel(74), 0)
  assert.equal(M.gpuLevel(75), 1)
  assert.equal(M.gpuLevel(90), 2)
  for (const level of [M.cpuLevel(null), M.memLevel(null), M.tempLevel(null), M.gpuLevel(null)]) {
    assert.equal(level, 0)
  }
})

// ----------------------------------------------------------------- colors

test("hex colors mix, clamp, and survive QML's #aarrggbb form", () => {
  assert.equal(M.blendHex("#000000", "#ffffff", 0.5), "#808080")
  assert.equal(M.blendHex("#ff0000", "#0000ff", 0), "#ff0000")
  assert.equal(M.blendHex("#ff0000", "#0000ff", 1), "#0000ff")
  assert.equal(M.blendHex("#336699", "#336699", 0.7), "#336699")
  assert.equal(M.blendHex("#000000", "#ffffff", 2), "#ffffff") // clamped
  assert.deepEqual(M.hexToRgb("#80a9b1d6"), { r: 0xa9, g: 0xb1, b: 0xd6 })
  assert.equal(M.blendHex("#80a9b1d6", "#80f7768e", 0.5), blendManual())
  function blendManual() {
    const a = { r: 0xa9, g: 0xb1, b: 0xd6 }
    const b = { r: 0xf7, g: 0x76, b: 0x8e }
    return M.rgbToHex({ r: (a.r + b.r) / 2, g: (a.g + b.g) / 2, b: (a.b + b.b) / 2 })
  }
})

test("theme mapping: warning eases the error color toward the text color", () => {
  assert.equal(M.colorForLevel(0, "#a9b1d6", "#f7768e"), "#a9b1d6")
  assert.equal(M.colorForLevel(2, "#a9b1d6", "#f7768e"), "#f7768e")
  const warning = M.colorForLevel(1, "#a9b1d6", "#f7768e")
  assert.notEqual(warning, "#a9b1d6")
  assert.notEqual(warning, "#f7768e")
  assert.equal(warning, M.blendHex("#f7768e", "#a9b1d6", 0.45))
})

// --------------------------------------------------------- primary values

test("every metric has a headline value of the right kind", () => {
  assert.equal(M.primaryValue("cpu", { usage: 23.4 }), 23.4)
  assert.equal(M.primaryValue("cpu", { usage: null }), null)
  assert.equal(M.primaryValue("cpu", null), null)
  assert.equal(M.primaryValue("memory", { percent: 62 }), 62)
  assert.equal(M.primaryValue("gpu", { gpus: [{ util: 12 }, { util: 44 }, { util: null }] }), 44)
  assert.equal(M.primaryValue("gpu", { gpus: [] }), null)
  assert.equal(M.primaryValue("disk", { readRate: 100, writeRate: 50 }), 150)
  assert.equal(M.primaryValue("net", { rxRate: 10, txRate: 5 }), 15)
  assert.equal(M.primaryValue("temp", { groups: [{ entries: [{ temp: 40 }] }, { entries: [{ temp: 61 }] }] }), 61)
})

test("metric level wires the right threshold family to each metric", () => {
  assert.equal(M.metricLevel("cpu", { usage: 96 }), 2)
  assert.equal(M.metricLevel("memory", { percent: 86 }), 1)
  assert.equal(M.metricLevel("temp", { groups: [{ entries: [{ temp: 91 }] }] }), 2)
  assert.equal(M.metricLevel("gpu", { gpus: [{ util: 80 }] }), 1)
  assert.equal(M.metricLevel("disk", { readRate: 1e9, writeRate: 1e9 }), 0) // rates never warn
  assert.equal(M.metricLevel("net", null), 0)
})

test("amd rows take a real name from vendor/device ids and read power1_input", () => {
  const plan = M.buildAmdCatPlan([{ card: "card2", files: {
    busy: "/sys/class/drm/card2/device/gpu_busy_percent",
    vramUsed: "/sys/class/drm/card2/device/mem_info_vram_used",
    vramTotal: "/sys/class/drm/card2/device/mem_info_vram_total",
    temp: "/sys/class/drm/card2/device/hwmon/hwmon2/temp1_input",
    power: "/sys/class/drm/card2/device/hwmon/hwmon2/power1_input",
    vendorId: "/sys/class/drm/card2/device/vendor",
    deviceId: "/sys/class/drm/card2/device/device",
  } }])
  const raw = ["12", "1048576", "8388608", "52000", "18400000", "0x1002", "0x67df"].join("\n")
  const rows = M.parseAmdReads(plan, raw)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, "RX 580")
  assert.equal(rows[0].util, 12)
  assert.equal(rows[0].tempC, 52)
  assert.equal(rows[0].powerW, 18.4)
})

test("a sysfs card with only vendor/device files produces no phantom row", () => {
  const plan = M.buildAmdCatPlan([{ card: "card1", files: {
    vendorId: "/sys/class/drm/card1/device/vendor",
    deviceId: "/sys/class/drm/card1/device/device",
  } }])
  const rows = M.parseAmdReads(plan, "0x10de\n0x2204")
  assert.equal(rows.length, 0)
})

// ------------------------------------------------------------------ report

for (const failure of failures) {
  console.error(`FAIL: ${failure.name}`)
  console.error(failure.error.stack || failure.error)
}
console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
