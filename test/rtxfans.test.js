// omwatch RTX fan tests — plain node asserts, no framework:
//
//   node test/rtxfans.test.js
//
// The tool (tools/omwatch-rtx-fans) is exercised end to end against a fake
// NVML shared object compiled from the C source below, so every write the
// tests trigger lands in a throwaway shim, never on hardware. The shim
// mirrors the real ABI (including the versioned nvmlFanSpeedInfo_t for RPM
// and the driver's policy auto-flip on SetFanSpeed_v2), so the tool's
// ctypes declarations are exactly what gets tested. Curve mapping and
// hysteresis vectors come verbatim from the original fan_curve.py mod's
// selftest. A live read-only check against the real driver is not part of
// this suite; run `python3 tools/omwatch-rtx-fans status --json` yourself.

const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const REPO = path.join(__dirname, "..")
const TOOL = path.join(REPO, "tools", "omwatch-rtx-fans")
const RTX = "NVIDIA GeForce RTX 3090"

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

// ------------------------------------------------------------ fake NVML

// A stand-in libnvidia-ml with the exact symbol set and ABI the tool binds.
// Device handles encode the index; a fixed magic base keeps "dev" values
// distinct. SetFanSpeed_v2 flips the policy to manual, exactly like the
// real driver, so the tool's external-restore detection is testable.
const SHIM_C = `
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <stdint.h>

#define MAXDEV 8
struct fdev { char name[64]; char uuid[80]; int fans; };
static struct fdev g_devs[MAXDEV];
static int g_ndevs = 0;
static unsigned g_speed[MAXDEV];
static unsigned g_policy[MAXDEV];
static unsigned g_rpm[MAXDEV];
static int g_temp = 34;
static int g_temp_fail = 0;
static int g_no_rpm = 0;
static int g_fail_sets = 0;
static int g_fail_policy_read = 0;
static FILE *g_log = NULL;
static int g_inited = 0;

static void cfg(void) {
  if (g_inited) return;
  g_inited = 1;
  const char *devs = getenv("FAKE_DEVICES");
  if (!devs || !*devs) devs = "NVIDIA GeForce RTX 3090|GPU-aaaa-3090|2";
  char *copy = strdup(devs), *p = copy;
  while (p && *p && g_ndevs < MAXDEV) {
    char *semi = strchr(p, ';'); if (semi) *semi = 0;
    char *bar1 = strchr(p, '|');
    char *bar2 = bar1 ? strchr(bar1 + 1, '|') : NULL;
    if (bar1 && bar2) {
      *bar1 = 0; *bar2 = 0;
      strncpy(g_devs[g_ndevs].name, p, 63);
      strncpy(g_devs[g_ndevs].uuid, bar1 + 1, 79);
      g_devs[g_ndevs].fans = atoi(bar2 + 1);
      g_ndevs++;
    }
    p = semi ? semi + 1 : NULL;
  }
  free(copy);
  const char *spd = getenv("FAKE_SPEED");
  unsigned s = spd ? (unsigned)atoi(spd) : 30;
  for (int i = 0; i < MAXDEV; i++) { g_speed[i] = s; g_policy[i] = 0; g_rpm[i] = 1200 + 8u * (unsigned)i; }
  const char *pol = getenv("FAKE_POLICY");
  if (pol && *pol) { unsigned v = (unsigned)atoi(pol); for (int i = 0; i < MAXDEV; i++) g_policy[i] = v; }
  const char *t = getenv("FAKE_TEMP"); if (t && *t) g_temp = atoi(t);
  const char *tf = getenv("FAKE_FAIL_TEMP"); if (tf && *tf == '1') g_temp_fail = 1;
  const char *nr = getenv("FAKE_NO_RPM"); if (nr && *nr == '1') g_no_rpm = 1;
  const char *fs_ = getenv("FAKE_FAIL_SETS"); if (fs_ && *fs_ == '1') g_fail_sets = 1;
  const char *fpr = getenv("FAKE_FAIL_POLICY_READ"); if (fpr && *fpr == '1') g_fail_policy_read = 1;
  const char *log = getenv("FAKE_LOG"); if (log && *log) g_log = fopen(log, "a");
  // The shim lives in one process per tool invocation; the call log is its
  // cross-process memory. Replaying it makes a later status see what an
  // earlier manual actually left behind, like the real driver would.
  if (log && *log) {
    FILE *replay = fopen(log, "r");
    if (replay) {
      char line[128];
      while (fgets(line, sizeof(line), replay)) {
        unsigned fan = 0, val = 0;
        if (sscanf(line, "SetFanSpeed_v2 fan=%u pct=%u", &fan, &val) == 2) {
          if (fan < MAXDEV) { g_speed[fan] = val; g_policy[fan] = 1; }
        } else if (sscanf(line, "SetFanControlPolicy fan=%u policy=%u", &fan, &val) == 2) {
          if (fan < MAXDEV) g_policy[fan] = val;
        } else if (sscanf(line, "SetDefaultFanSpeed_v2 fan=%u", &fan) == 1) {
          if (fan < MAXDEV) g_policy[fan] = 0;
        }
      }
      fclose(replay);
    }
  }
}

static void rec(const char *line) {
  if (g_log) { fputs(line, g_log); fflush(g_log); }
}

static int idxof(void *dev) { return (int)((uintptr_t)dev & 0xFF); }

int nvmlInit_v2(void) { cfg(); return 0; }
int nvmlShutdown(void) { return 0; }
const char *nvmlErrorString(int rc) { (void)rc; return "fake nvml error"; }

int nvmlSystemGetDriverVersion(char *buf, unsigned len) {
  snprintf(buf, len, "%s", "620.85.02");
  return 0;
}

int nvmlDeviceGetCount_v2(unsigned *count) { cfg(); *count = (unsigned)g_ndevs; return 0; }

int nvmlDeviceGetHandleByIndex_v2(int index, void **dev) {
  cfg();
  if (index < 0 || index >= g_ndevs) return 10;
  *dev = (void *)(uintptr_t)(0xC0DE0000u + (unsigned)index);
  return 0;
}

int nvmlDeviceGetHandleByUUID(const char *uuid, void **dev) {
  cfg();
  for (int i = 0; i < g_ndevs; i++)
    if (strcmp(g_devs[i].uuid, uuid) == 0) {
      *dev = (void *)(uintptr_t)(0xC0DE0000u + (unsigned)i);
      return 0;
    }
  return 12;
}

int nvmlDeviceGetName(void *dev, char *buf, unsigned len) {
  snprintf(buf, len, "%s", g_devs[idxof(dev)].name);
  return 0;
}

int nvmlDeviceGetUUID(void *dev, char *buf, unsigned len) {
  snprintf(buf, len, "%s", g_devs[idxof(dev)].uuid);
  return 0;
}

int nvmlDeviceGetNumFans(void *dev, unsigned *n) {
  *n = (unsigned)g_devs[idxof(dev)].fans;
  return 0;
}

int nvmlDeviceGetFanSpeed_v2(void *dev, unsigned fan, unsigned *speed) {
  *speed = g_speed[idxof(dev)];
  (void)fan;
  return 0;
}

int nvmlDeviceGetFanSpeedRPM(void *dev, void *info) {
  if (g_no_rpm) return 2;
  unsigned *u = (unsigned *)info;
  if (u[0] != (12u | (1u << 24))) return 10;
  if (u[1] >= MAXDEV) return 10;
  u[2] = g_rpm[u[1]];
  return 0;
}

int nvmlDeviceGetFanControlPolicy_v2(void *dev, unsigned fan, unsigned *policy) {
  if (g_fail_policy_read) return 2;
  *policy = g_policy[idxof(dev)];
  (void)fan;
  return 0;
}

int nvmlDeviceSetFanControlPolicy(void *dev, unsigned fan, unsigned policy) {
  if (g_fail_sets) return 4;
  char line[80];
  snprintf(line, sizeof(line), "SetFanControlPolicy fan=%u policy=%u\\n", fan, policy);
  rec(line);
  g_policy[idxof(dev)] = policy;
  return 0;
}

int nvmlDeviceSetFanSpeed_v2(void *dev, unsigned fan, unsigned speed) {
  if (g_fail_sets) return 4;
  if (speed > 100) return 10;
  char line[80];
  snprintf(line, sizeof(line), "SetFanSpeed_v2 fan=%u pct=%u\\n", fan, speed);
  rec(line);
  g_speed[idxof(dev)] = speed;
  g_policy[idxof(dev)] = 1;
  return 0;
}

int nvmlDeviceSetDefaultFanSpeed_v2(void *dev, unsigned fan) {
  if (g_fail_sets) return 4;
  char line[80];
  snprintf(line, sizeof(line), "SetDefaultFanSpeed_v2 fan=%u\\n", fan);
  rec(line);
  g_policy[idxof(dev)] = 0;
  return 0;
}

int nvmlDeviceGetTemperature(void *dev, int type, unsigned *temp) {
  if (g_temp_fail) return 1;
  *temp = (unsigned)g_temp;
  (void)dev; (void)type;
  return 0;
}

int nvmlDeviceGetMinMaxFanSpeed(void *dev, unsigned *mn, unsigned *mx) {
  *mn = 30; *mx = 100;
  (void)dev;
  return 0;
}
`

// A second shim without the policy setter, so "restore path unavailable"
// is a real missing symbol, not a stub.
const SHIM_MIN_C = SHIM_C.replace(
  "int nvmlDeviceSetFanControlPolicy(void *dev, unsigned fan, unsigned policy) {",
  "static int nvmlDeviceSetFanControlPolicy_unused(void *dev, unsigned fan, unsigned policy) {")

function compileShim(dir, source, name) {
  const cpath = path.join(dir, name + ".c")
  const sopath = path.join(dir, name + ".so")
  fs.writeFileSync(cpath, source)
  const cc = spawnSync("cc", ["-shared", "-fPIC", "-O0", "-o", sopath, cpath], { encoding: "utf8" })
  if (cc.status !== 0) throw new Error("cc failed: " + cc.stderr)
  return sopath
}

// ------------------------------------------------------------ runner

function run(args, env) {
  const r = spawnSync("python3", [TOOL].concat(args), {
    encoding: "utf8",
    cwd: REPO,
    env: Object.assign({}, process.env, env || {}),
  })
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" }
}

function runJson(args, env) {
  const r = run(args, env)
  let json = null
  try { json = JSON.parse(r.stdout.trim().split("\n")[0]) } catch (e) { json = null }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr }
}

function makeEnv(tmp, extra) {
  const log = path.join(tmp, "calls.log")
  fs.mkdirSync(tmp, { recursive: true })
  fs.writeFileSync(log, "")  // empty by default: refusal tests assert no writes
  return Object.assign({
    OMWATCH_RTX_FANS_NVML_LIB: shimFull,
    OMWATCH_RTX_FANS_RUNDIR: path.join(tmp, "run"),
    OMWATCH_RTX_FANS_HEARTBEAT: path.join(tmp, "heart"),
    OMWATCH_RTX_FANS_NO_ESCALATE: "1",
    FAKE_LOG: log,
  }, extra || {})
}

// The in-process python driver for the pure functions and guard_tick
// streaks, where ticks must share memory across calls.
const DRIVER = `
import importlib.util, importlib.machinery, json, sys, time, tempfile, os

loader = importlib.machinery.SourceFileLoader("ortf", sys.argv[1])
spec = importlib.util.spec_from_loader("ortf", loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)

# A fresh heartbeat file: /proc mtimes read as ancient and would trip the
# stale check before the case under test.
HB = tempfile.mkstemp(prefix="heart", suffix=".tmp")[1]
os.utime(HB)

def state_for(uuid="GPU-x", fans=None, mode="manual", hb=None, **extra):
    s = {"uuid": uuid, "fans": fans or {"0": 45, "1": 45},
         "heartbeat": hb or HB,
         "staleAfter": 90, "leaseEndsAt": time.time() + 900, "thermalC": 84,
         "mode": mode}
    s.update(extra)
    return s

class FakeNvml:
    def __init__(self, devices, name_override=None, temp=50, temp_fail=False,
                 policy=1, set_speed_rc=0, by_uuid_rc=0, speeds=None,
                 fail_sets=False):
        self.devices = devices
        self.name_override = name_override
        self.temp = temp
        self.temp_fail = temp_fail
        self.policy_value = policy
        self.set_speed_rc = set_speed_rc
        self.by_uuid_rc = by_uuid_rc
        self.speeds = dict(speeds or {})
        self.writes = []
        self.fail_sets = fail_sets

    def device_by_uuid(self, uuid):
        if self.by_uuid_rc:
            return self.by_uuid_rc, None
        for i, d in enumerate(self.devices):
            if d["uuid"] == uuid:
                return 0, i
        return 12, None

    def name(self, i):
        if self.name_override is not None:
            return 0, self.name_override
        return 0, self.devices[i]["name"]

    def temperature(self, i):
        if self.temp_fail:
            return 1, 0
        return 0, self.temp

    def policy(self, i, fan):
        return 0, self.policy_value

    def set_speed(self, i, fan, pct):
        if self.set_speed_rc:
            return self.set_speed_rc
        self.writes.append(("speed", fan, pct))
        self.speeds[fan] = pct
        return 0

    def set_policy(self, i, fan, p):
        if self.fail_sets:
            return 4
        self.writes.append(("policy", fan, p))
        self.policy_value = p
        return 0

    def set_default_speed(self, i, fan):
        if self.fail_sets:
            return 4
        self.writes.append(("default", fan))
        self.policy_value = 0
        return 0

    def error_string(self, rc):
        return "fake error %d" % rc

failures = []

def check(name, got, want):
    if got != want:
        failures.append("%s: got %r want %r" % (name, got, want))

case = sys.argv[2]

if case == "curve_map":
    # Verbatim from the original mod's selftest.
    vectors = [(38, 55), (40, 55), (42, 65), (50, 65), (52, 75), (58, 75),
               (60, 85), (64, 85), (66, 95), (70, 95), (72, 100), (85, 100)]
    bands = m.CURVE_BANDS_DEFAULT
    for temp, want in vectors:
        check("curve_pct(%d)" % temp, m.curve_pct(temp, bands), want)
    check("fallback", m.curve_pct(200, bands), m.CURVE_FALLBACK_PCT)

elif case == "curve_hysteresis":
    # Verbatim vectors: (current, temp, seconds_since_change, allowed)
    vectors = [
        (55, 41, 10, False), (55, 42, 10, True),
        (65, 39, 10, False), (65, 38, 10, True),
        (65, 51, 10, False), (65, 52, 10, True),
        (75, 59, 10, False), (75, 60, 10, True),
        (85, 65, 10, False), (85, 66, 10, True),
        (95, 71, 10, False), (95, 72, 10, True),
        (100, 69, 10, False), (100, 68, 10, True),
        (95, 63, 299, False), (95, 63, 300, True),
        (95, 68, 999, False),
    ]
    bands = m.CURVE_BANDS_DEFAULT
    for current, temp, since, want in vectors:
        target = m.curve_pct(temp, bands)
        got = m.curve_should_apply(current, target, temp, since, bands)
        check("gate(%d,%d,%d)" % (current, temp, since), got, want)

elif case == "validate_bands":
    check("descending", m.validate_bands(((50, 55), (40, 65))), "band temps must ascend strictly")
    check("low pct", "outside" in m.validate_bands(((40, 5),)), True)
    check("ok", m.validate_bands(m.CURVE_BANDS_DEFAULT), None)

elif case == "tick_identity":
    # Name drift and handle loss revert after the streak.
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], name_override="Tesla K80")
    state = state_for()
    mem = {}
    r1 = m.guard_tick(nv, state, mem)
    r2 = m.guard_tick(nv, state, mem)
    check("first", r1["reason"], "identity-unverified")
    r3 = m.guard_tick(nv, state, mem)
    check("third", (r3["done"], r3["reason"]), (True, "identity-changed"))
    check("no name drift writes", nv.writes, [])

    nv2 = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], by_uuid_rc=9)
    mem2 = {}
    m.guard_tick(nv2, state, mem2)
    m.guard_tick(nv2, state, mem2)
    r = m.guard_tick(nv2, state, mem2)
    check("lost", (r["done"], r["reason"]), (True, "device-lost"))

elif case == "tick_temp_streak":
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], temp_fail=True)
    state = state_for()
    mem = {}
    for i in range(4):
        r = m.guard_tick(nv, state, mem)
        check("hold %d" % i, r["done"], False)
    r = m.guard_tick(nv, state, mem)
    check("fifth", (r["done"], r["reason"]), (True, "temp-unreadable"))

elif case == "tick_external_restore":
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], policy=0)
    state = state_for()
    r = m.guard_tick(nv, state, {})
    check("reason", (r["done"], r["reason"]), (True, "policy-restored-externally"))
    check("no writes", nv.writes, [])

elif case == "tick_apply_streak":
    # Single fan: the apply failure streak counts one increment per fan per
    # tick, so a lone fan hits the revert on the fifth tick.
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], set_speed_rc=4)
    state = state_for(fans={"0": 45})
    mem = {}
    for i in range(4):
        r = m.guard_tick(nv, state, mem)
        check("hold %d" % i, r["done"], False)
    r = m.guard_tick(nv, state, mem)
    check("fifth", (r["done"], r["reason"]), (True, "reassert-failed"))

elif case == "curve_gate":
    # Band transitions through the hysteresis, driven through guard_tick,
    # with the band edges exactly as the original mod defines them: the
    # 65% band spans up to 50C, the 75% band up to 58C, the 85% band to
    # 64C, so leaving 65 upward needs 52C, leaving 75 upward needs 60C.
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], temp=51)
    state = state_for(fans={"0": 65, "1": 65}, mode="curve", curvePct=65,
                      curveChangedAt=time.time() - 10,
                      curveBands=[list(b) for b in m.CURVE_BANDS_DEFAULT])
    mem = {}
    writes_before = len(nv.writes)
    m.guard_tick(nv, state, mem)
    # 51C target 75; heating past the 50 edge needs >= 52: holds, no writes.
    # A hold leaves the state untouched; mem only mirrors applied bands.
    check("gate hold", (state["curvePct"], len(nv.writes)), (65, writes_before))
    nv.temp = 52
    m.guard_tick(nv, state, mem)
    check("heat apply", mem.get("curvePct"), 75)
    nv.temp = 59
    m.guard_tick(nv, state, mem)
    # 59C target 85; heating past the 58 edge needs >= 60: holds. mem keeps
    # carrying the applied band across ticks, like the daemon's memory.
    check("second gate hold", mem.get("curvePct"), 75)
    nv.temp = 60
    m.guard_tick(nv, state, mem)
    check("second heat apply", mem.get("curvePct"), 85)
    nv.temp = 49
    m.guard_tick(nv, state, mem)
    # Cooling from 85 needs <= 56 (the 85 band starts at 58): 49 applies.
    check("cool apply", mem.get("curvePct"), 65)
    check("cool write", [w for w in nv.writes if w[0] == "speed"][-1][2], 65)

elif case == "curve_resync":
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], temp=63)
    state = state_for(fans={"0": 95, "1": 95}, mode="curve", curvePct=95,
                      curveChangedAt=time.time() - 301,
                      curveBands=[list(b) for b in m.CURVE_BANDS_DEFAULT])
    r = m.guard_tick(nv, state, {})
    # Target at 63C is 85; hysteresis alone would need <= 62, but the 5
    # minute resync window allows the change.
    check("resync apply", r.get("statePatch", {}).get("curvePct"), 85)

elif case == "revert_transient":
    # A transient device lookup failure during a revert must not erase the
    # supervised state or the evidence, and a later good lookup must finish
    # the revert with verification.
    hb = os.environ["OMWATCH_RTX_FANS_HEARTBEAT"]
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], temp=50,
                  policy=0)
    nv.by_uuid_rc = 9
    state = state_for(hb=hb)
    m.write_state(state)
    with open(hb, "a"):
        pass
    r1 = m.revert_to_driver(nv, state, "stale", dev=None, attempts=0)
    check("unverified", r1.get("verified"), False)
    check("lookup error kept", any("lookup" in e for e in r1["errors"]), True)
    check("state retained", os.path.exists(m.state_path()), True)
    rec = json.load(open(os.path.join(m.rundir(), m.REVERT_FILE)))
    check("evidence unverified", rec.get("verified"), False)
    # The lookup comes back: the same supervised revert now verifies.
    nv.by_uuid_rc = 0
    rc, dev = nv.device_by_uuid(state["uuid"])
    r2 = m.revert_to_driver(nv, state, "stale", dev=dev, attempts=1)
    check("verified", r2.get("verified"), True)
    check("state cleaned", os.path.exists(m.state_path()), False)
    check("heartbeat cleaned", os.path.exists(hb), False)
    rec2 = json.load(open(os.path.join(m.rundir(), m.REVERT_FILE)))
    check("evidence verified", rec2.get("verified"), True)
    check("attempts counted", rec2.get("attempts"), 1)

elif case == "revert_unverified_writes":
    # Write failures during a revert keep everything and say so.
    hb = os.environ["OMWATCH_RTX_FANS_HEARTBEAT"]
    nv = FakeNvml([{"uuid": "GPU-x", "name": m.RTX_MODEL, "fans": 2}], temp=50,
                  fail_sets=True)
    state = state_for(hb=hb)
    m.write_state(state)
    with open(hb, "a"):
        pass
    rc, dev = nv.device_by_uuid(state["uuid"])
    r = m.revert_to_driver(nv, state, "thermal", dev=dev, attempts=0)
    check("unverified", r.get("verified"), False)
    check("state retained", os.path.exists(m.state_path()), True)
    check("heartbeat retained", os.path.exists(hb), True)
    rec = json.load(open(os.path.join(m.rundir(), m.REVERT_FILE)))
    check("evidence unverified", rec.get("verified"), False)

if failures:
    print("\\n".join(failures))
    sys.exit(1)
print("ok " + case)
`

function runDriver(caseName, env) {
  const r = spawnSync("python3", ["-c", DRIVER, TOOL, caseName], {
    encoding: "utf8",
    cwd: REPO,
    env: Object.assign({}, process.env,
      { OMWATCH_RTX_FANS_CURVE: "" }, env || {}),
  })
  return { status: r.status, output: (r.stdout || "") + (r.stderr || "") }
}

// ------------------------------------------------------------ fixtures

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rtxfans-test-"))
const shimFull = compileShim(tmpRoot, SHIM_C, "fakefull")
const shimMinimal = compileShim(tmpRoot, SHIM_MIN_C, "fakemin")

const DEVICES_MIXED = [
  RTX + "|GPU-3090-real|2",
  "Tesla K80|GPU-k80-one|0",
  "Tesla K80|GPU-k80-two|0",
].join(";")

// ------------------------------------------------------------ tests

test("status picks the exact RTX 3090 and only reports the K80s as ignored", () => {
  const r = runJson(["status", "--json"], makeEnv(path.join(tmpRoot, "t1"), {
    FAKE_DEVICES: DEVICES_MIXED,
  }))
  assert.equal(r.status, 0)
  assert.equal(r.json.error, undefined)
  assert.equal(r.json.gpu.name, RTX)
  assert.equal(r.json.gpu.uuid, "GPU-3090-real")
  assert.equal(r.json.devicesSeen.length, 3)
  assert.ok(r.json.devicesSeen.some((d) => d.name === "Tesla K80"))
})

test("status surfaces percent, rpm and policy per fan", () => {
  const r = runJson(["status", "--json"], makeEnv(path.join(tmpRoot, "t2"), {
    FAKE_DEVICES: DEVICES_MIXED,
  }))
  assert.equal(r.status, 0)
  assert.equal(r.json.fanCount, 2)
  assert.equal(r.json.fans[0].percent, 30)
  assert.equal(r.json.fans[0].rpm, 1200)
  assert.equal(r.json.fans[1].rpm, 1208)
  assert.equal(r.json.fans[0].policyName, "auto")
  assert.equal(r.json.tempC, 34)
  assert.equal(r.json.driver, "620.85.02")
  assert.equal(r.json.fanRange.min, 30)
})

test("rpm falls back to percent on a nonzero rc without crashing", () => {
  const r = runJson(["status", "--json"], makeEnv(path.join(tmpRoot, "t3"), {
    FAKE_NO_RPM: "1",
  }))
  assert.equal(r.status, 0)
  assert.equal(r.json.fans[0].rpm, null)
  assert.equal(r.json.fans[0].percent, 30)
})

test("status refuses anything when no RTX 3090 exists, even with K80s present", () => {
  const r = runJson(["status", "--json"], makeEnv(path.join(tmpRoot, "t4"), {
    FAKE_DEVICES: "Tesla K80|GPU-k80-one|0;Tesla K80|GPU-k80-two|0",
  }))
  assert.equal(r.status, 1)
  assert.equal(r.json.error, "no-device")
  assert.ok(r.json.detail.includes("Tesla K80"))
})

test("two identical 3090s are ambiguous without a uuid pin; the pin selects", () => {
  const two = [RTX + "|GPU-a|2", RTX + "|GPU-b|2"].join(";")
  const env = makeEnv(path.join(tmpRoot, "t5"), { FAKE_DEVICES: two })
  const amb = runJson(["status", "--json"], env)
  assert.equal(amb.status, 1)
  assert.ok(amb.json.detail.includes("--uuid"))
  const pinned = runJson(["status", "--json", "--uuid", "GPU-b"], env)
  assert.equal(pinned.status, 0)
  assert.equal(pinned.json.gpu.uuid, "GPU-b")
})

test("a uuid that resolves to a non-3090 is refused", () => {
  const r = runJson(["status", "--json", "--uuid", "GPU-k80-one"], makeEnv(path.join(tmpRoot, "t6"), {
    FAKE_DEVICES: DEVICES_MIXED,
  }))
  assert.equal(r.status, 1)
  assert.ok(r.json.detail.includes("not an " + RTX))
})

test("manual is refused unprivileged before any write is attempted", () => {
  const r = runJson(["manual", "--pct", "45"], makeEnv(path.join(tmpRoot, "t7")))
  assert.equal(r.status, 3)
  assert.equal(r.json.error, "not-privileged")
  assert.equal(fs.readFileSync(path.join(tmpRoot, "t7", "calls.log"), "utf8"), "")
})

test("manual is refused when the restore path has no policy setter", () => {
  const env = makeEnv(path.join(tmpRoot, "t8"), {
    OMWATCH_RTX_FANS_NVML_LIB: shimMinimal,
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
  })
  const r = runJson(["manual", "--pct", "45"], env)
  assert.equal(r.status, 3)
  assert.equal(r.json.error, "fallback-unavailable")
  assert.ok(r.json.detail.includes("setFanControlPolicy"))
  assert.equal(fs.readFileSync(env.FAKE_LOG, "utf8"), "")
})

test("manual is refused when the current policy value is unknown", () => {
  const r = runJson(["manual", "--pct", "45"], makeEnv(path.join(tmpRoot, "t9"), {
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
    FAKE_POLICY: "5",
  }))
  assert.equal(r.status, 3)
  assert.equal(r.json.error, "fallback-unavailable")
  assert.ok(r.json.detail.includes("unknown"))
  assert.equal(fs.readFileSync(path.join(tmpRoot, "t9", "calls.log"), "utf8"), "")
})

test("percent writes are bounded to the driver's range", () => {
  const r = runJson(["manual", "--pct", "10"], makeEnv(path.join(tmpRoot, "t10"), {
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
  }))
  assert.equal(r.status, 2)
  assert.equal(r.json.error, "bad-args")
  assert.equal(fs.readFileSync(path.join(tmpRoot, "t10", "calls.log"), "utf8"), "")
})

test("manual engages with an explicit policy flip and both fans, in test mode without a daemon", () => {
  const env = makeEnv(path.join(tmpRoot, "t11"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  const r = runJson(["manual", "--pct", "45"], env)
  assert.equal(r.status, 0)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.testMode, true)
  const log = fs.readFileSync(env.FAKE_LOG, "utf8")
  assert.ok(log.includes("SetFanControlPolicy fan=0 policy=1"))
  assert.ok(log.includes("SetFanControlPolicy fan=1 policy=1"))
  assert.ok(log.includes("SetFanSpeed_v2 fan=0 pct=45"))
  assert.ok(log.includes("SetFanSpeed_v2 fan=1 pct=45"))
  const state = JSON.parse(fs.readFileSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "state.json"), "utf8"))
  assert.equal(state.mode, "manual")
  assert.equal(state.fans["0"], 45)
  assert.equal(state.heartbeat, env.OMWATCH_RTX_FANS_HEARTBEAT)
  // The shim mirrors the driver: the speed write flipped policy to manual.
  const st = runJson(["status", "--json"], env)
  assert.equal(st.json.fans[0].policyName, "manual")
})

test("curve engages opt-in, seeds the current band, and stays out of default manual", () => {
  const env = makeEnv(path.join(tmpRoot, "t12"), {
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
    FAKE_TEMP: "52",
  })
  const plain = runJson(["manual", "--pct", "40"], env)
  assert.equal(plain.json.mode, "manual")
  const r = runJson(["manual", "--curve"], env)
  assert.equal(r.status, 0)
  assert.equal(r.json.mode, "curve")
  assert.deepEqual(r.json.curve.bands, [[40, 55], [50, 65], [58, 75], [64, 85], [70, 95]])
  // 52C sits in the <=58 band: 75%.
  assert.equal(r.json.curve.startPct, 75)
  const log = fs.readFileSync(env.FAKE_LOG, "utf8")
  assert.ok(log.includes("SetFanSpeed_v2 fan=0 pct=75"))
  const state = JSON.parse(fs.readFileSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "state.json"), "utf8"))
  assert.equal(state.curvePct, 75)
})

test("guard tick re-asserts manual targets while the heartbeat is fresh", () => {
  const env = makeEnv(path.join(tmpRoot, "t13"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  const engage = runJson(["manual", "--pct", "45"], env)
  assert.equal(engage.status, 0)
  fs.utimesSync(env.OMWATCH_RTX_FANS_HEARTBEAT, new Date(), new Date())
  const callsBefore = fs.readFileSync(env.FAKE_LOG, "utf8").split("\n").length
  const tick = runJson(["tick"], env)
  assert.equal(tick.status, 0)
  assert.equal(tick.json.done, false)
  assert.equal(tick.json.reason, "hold")
  assert.ok(tick.json.actions.includes("assert fan0 45%"))
  assert.ok(fs.readFileSync(env.FAKE_LOG, "utf8").split("\n").length > callsBefore)
})

test("a stale heartbeat reverts to driver auto, verified, and clears the lease", () => {
  const env = makeEnv(path.join(tmpRoot, "t14"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  assert.equal(runJson(["manual", "--pct", "45"], env).status, 0)
  const old = new Date(Date.now() - 120000)
  fs.utimesSync(env.OMWATCH_RTX_FANS_HEARTBEAT, old, old)
  const tick = runJson(["tick"], env)
  assert.equal(tick.json.done, true)
  assert.equal(tick.json.reason, "stale")
  assert.equal(tick.json.performed, "revert")
  assert.equal(tick.json.verified, true)
  const log = fs.readFileSync(env.FAKE_LOG, "utf8")
  assert.ok(log.includes("SetFanControlPolicy fan=0 policy=0"))
  assert.ok(log.includes("SetDefaultFanSpeed_v2 fan=0"))
  assert.ok(log.includes("SetFanControlPolicy fan=1 policy=0"))
  assert.ok(fs.existsSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "last-revert.json")))
  assert.equal(fs.existsSync(env.OMWATCH_RTX_FANS_RUNDIR + "/state.json"), false)
  assert.equal(fs.existsSync(env.OMWATCH_RTX_FANS_HEARTBEAT), false)
  const revert = JSON.parse(fs.readFileSync(
    path.join(env.OMWATCH_RTX_FANS_RUNDIR, "last-revert.json"), "utf8"))
  assert.equal(revert.reason, "stale")
  assert.equal(revert.verified, true)
})

test("ttl and stale clamp to 1-900 and 1-90 whatever a caller passes", () => {
  const low = makeEnv(path.join(tmpRoot, "clamp_low"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  const r = runJson(["manual", "--pct", "45", "--ttl", "0", "--stale", "0"], low)
  assert.equal(r.status, 0)
  const s = JSON.parse(fs.readFileSync(path.join(low.OMWATCH_RTX_FANS_RUNDIR, "state.json"), "utf8"))
  assert.equal(s.staleAfter, 1)
  assert.ok(s.leaseEndsAt - s.engagedAt <= 2, "ttl clamped near 1s")
  assert.ok(s.leaseEndsAt - s.engagedAt >= 1, "ttl floor of 1s kept")

  const high = makeEnv(path.join(tmpRoot, "clamp_high"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  const r2 = runJson(["manual", "--pct", "45", "--ttl", "5000", "--stale", "500"], high)
  assert.equal(r2.status, 0)
  const s2 = JSON.parse(fs.readFileSync(path.join(high.OMWATCH_RTX_FANS_RUNDIR, "state.json"), "utf8"))
  assert.equal(s2.staleAfter, 90)
  assert.ok(s2.leaseEndsAt - s2.engagedAt <= 901, "ttl capped at 900s")
})

test("test mode never invokes sudo, with or without the root override", () => {
  // No NO_ESCALATE, no TEST_ROOT: the privileged command must refuse on the
  // spot. Before the guard this exec'd sudo, which as root would have
  // dropped the fake library and written to the real driver.
  const env = makeEnv(path.join(tmpRoot, "nosudo"), {
    OMWATCH_RTX_FANS_NO_ESCALATE: "",
  })
  delete env.OMWATCH_RTX_FANS_NO_ESCALATE
  const r = runJson(["manual", "--pct", "45"], env)
  assert.equal(r.status, 3)
  assert.equal(r.json.error, "not-privileged")
  assert.ok(r.json.detail.includes("test mode never invokes sudo"))
  assert.equal(fs.readFileSync(env.FAKE_LOG, "utf8"), "")
  const a = runJson(["auto"], env)
  assert.equal(a.status, 3)
  assert.equal(a.json.error, "not-privileged")
  assert.equal(fs.readFileSync(env.FAKE_LOG, "utf8"), "")
})

test("a failed apply retains the supervised state, heartbeat and evidence", () => {
  const env = makeEnv(path.join(tmpRoot, "applyfail"), {
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
    FAKE_FAIL_SETS: "1",
  })
  const r = runJson(["manual", "--pct", "45"], env)
  assert.equal(r.status, 4)
  assert.equal(r.json.error, "apply-failed")
  assert.equal(r.json.verified, false)
  // Nothing erased: the lease, the heartbeat and the revert evidence all
  // stay on disk so supervision can retry.
  assert.ok(fs.existsSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "state.json")))
  assert.ok(fs.existsSync(env.OMWATCH_RTX_FANS_HEARTBEAT))
  const revert = JSON.parse(fs.readFileSync(
    path.join(env.OMWATCH_RTX_FANS_RUNDIR, "last-revert.json"), "utf8"))
  assert.equal(revert.reason, "apply-failed")
  assert.equal(revert.verified, false)
  assert.ok(fs.existsSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "state.json")))
})

test("a failed auto retains state and evidence instead of pretending success", () => {
  const env = makeEnv(path.join(tmpRoot, "autofail"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  assert.equal(runJson(["manual", "--pct", "45"], env).status, 0)
  const failEnv = Object.assign({}, env, { FAKE_FAIL_SETS: "1" })
  const r = runJson(["auto"], failEnv)
  assert.equal(r.status, 4)
  assert.equal(r.json.error, "restore-failed")
  assert.equal(r.json.verified, false)
  assert.ok(r.json.detail.includes("retained"))
  assert.ok(fs.existsSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "state.json")))
  const revert = JSON.parse(fs.readFileSync(
    path.join(env.OMWATCH_RTX_FANS_RUNDIR, "last-revert.json"), "utf8"))
  assert.equal(revert.reason, "auto")
  assert.equal(revert.verified, false)
})

test("an overheated gpu reverts immediately", () => {
  const env = makeEnv(path.join(tmpRoot, "t15"), {
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
    FAKE_TEMP: "90",
  })
  assert.equal(runJson(["manual", "--pct", "45"], env).status, 0)
  const tick = runJson(["tick"], env)
  assert.equal(tick.json.reason, "thermal")
})

test("an expired lease reverts even with a fresh heartbeat", () => {
  const env = makeEnv(path.join(tmpRoot, "t16"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  assert.equal(runJson(["manual", "--pct", "45", "--ttl", "1"], env).status, 0)
  fs.utimesSync(env.OMWATCH_RTX_FANS_HEARTBEAT, new Date(), new Date())
  const wait = spawnSync("sleep", ["1.3"])
  assert.equal(wait.status, 0)
  const tick = runJson(["tick"], env)
  assert.equal(tick.json.reason, "ttl-expired")
})

test("auto restores driver control and removes the override", () => {
  const env = makeEnv(path.join(tmpRoot, "t17"), { OMWATCH_RTX_FANS_TEST_ROOT: "1" })
  assert.equal(runJson(["manual", "--pct", "80"], env).status, 0)
  const r = runJson(["auto"], env)
  assert.equal(r.status, 0)
  assert.equal(r.json.ok, true)
  const log = fs.readFileSync(env.FAKE_LOG, "utf8")
  assert.ok(log.includes("SetFanControlPolicy fan=0 policy=0"))
  assert.ok(log.includes("SetDefaultFanSpeed_v2 fan=1"))
  assert.equal(fs.existsSync(path.join(env.OMWATCH_RTX_FANS_RUNDIR, "state.json")), false)
  assert.equal(fs.existsSync(env.OMWATCH_RTX_FANS_HEARTBEAT), false)
  const st = runJson(["status", "--json"], env)
  assert.equal(st.json.fans[0].policyName, "auto")
  assert.equal(st.json.manual.active, false)
})

test("preflight proves the write path or says exactly why it cannot", () => {
  const bad = runJson(["preflight"], makeEnv(path.join(tmpRoot, "t18a")))
  assert.equal(bad.status, 3)
  assert.equal(bad.json.privilegedPath, false)
  const good = runJson(["preflight"], makeEnv(path.join(tmpRoot, "t18b"), {
    OMWATCH_RTX_FANS_TEST_ROOT: "1",
  }))
  assert.equal(good.status, 0)
  assert.equal(good.json.ok, true)
  assert.equal(good.json.privileged, true)
  assert.equal(good.json.fanCount, 2)
})

test("curve mapping matches the original mod's selftest vectors", () => {
  const r = runDriver("curve_map")
  assert.equal(r.status, 0, r.output)
})

test("curve hysteresis gate matches the original mod's selftest vectors", () => {
  const r = runDriver("curve_hysteresis")
  assert.equal(r.status, 0, r.output)
})

test("curve bands are validated before engage", () => {
  const r = runDriver("validate_bands")
  assert.equal(r.status, 0, r.output)
})

test("guard reverts on identity drift, handle loss, temp and apply streaks", () => {
  for (const c of ["tick_identity", "tick_temp_streak", "tick_external_restore",
                   "tick_apply_streak"]) {
    const r = runDriver(c)
    assert.equal(r.status, 0, c + ": " + r.output)
  }
})

test("guard curve gate transitions and the resync window behave like the mod", () => {
  for (const c of ["curve_gate", "curve_resync"]) {
    const r = runDriver(c)
    assert.equal(r.status, 0, c + ": " + r.output)
  }
})

test("a transient device lookup during revert retains state, then verifies", () => {
  const dir = path.join(tmpRoot, "transient")
  fs.mkdirSync(path.join(dir, "run"), { recursive: true })
  const r = runDriver("revert_transient", {
    OMWATCH_RTX_FANS_RUNDIR: path.join(dir, "run"),
    OMWATCH_RTX_FANS_HEARTBEAT: path.join(dir, "heart"),
  })
  assert.equal(r.status, 0, r.output)
})

test("failed revert writes retain state, heartbeat and unverified evidence", () => {
  const dir = path.join(tmpRoot, "revertfail")
  fs.mkdirSync(path.join(dir, "run"), { recursive: true })
  const r = runDriver("revert_unverified_writes", {
    OMWATCH_RTX_FANS_RUNDIR: path.join(dir, "run"),
    OMWATCH_RTX_FANS_HEARTBEAT: path.join(dir, "heart"),
  })
  assert.equal(r.status, 0, r.output)
})

test("RtxFans.qml is structurally sound and free of the xorg path", () => {
  const qml = fs.readFileSync(path.join(REPO, "RtxFans.qml"), "utf8")
  let depth = 0
  for (const ch of qml) {
    if (ch === "{") depth++
    if (ch === "}") depth--
    assert.ok(depth >= 0, "unbalanced braces")
  }
  assert.equal(depth, 0, "unbalanced braces")
  assert.ok(qml.includes("implicitHeight"))
  assert.ok(qml.includes("width: parent ? parent.width : 0"))
  assert.ok(qml.includes("/home/user/.local/bin/omwatch-rtx-fans"))
  assert.equal(qml.includes("nvidia-settings"), false)
  assert.equal(qml.includes("DISPLAY"), false)
  assert.equal(qml.includes("Coolbits"), false)
  assert.equal(qml.includes("nvmlDeviceGetFanSpeedRPM"), false)
  // User-facing strings stay free of em dashes.
  assert.equal(qml.includes("\u2014"), false)
})

test("every refresh path is gated on panelOpen && visible", () => {
  const qml = fs.readFileSync(path.join(REPO, "RtxFans.qml"), "utf8")
  // The gate is declared with a safe default: an aliased invocation without
  // the property stays closed.
  assert.ok(qml.includes("property bool panelOpen: false"))
  // The single refresh gate lives inside pollNow, so every caller inherits it.
  assert.ok(qml.includes("if (!root.panelOpen || !root.visible) return"))
  // Both timers carry the gate in their running binding.
  assert.ok(qml.includes("running: root.panelOpen && root.visible && root.writeActive"))
  assert.ok(qml.includes("running: root.panelOpen && root.visible && root.toolInstalled"))
  // The action-finished re-read goes through pollNow, inheriting the gate.
  assert.ok(qml.includes("root.pollNow()"))
  assert.equal((qml.match(/running: root\.visible/) || []).length, 0,
    "a timer must not run on visible alone")
})

test("the component works under an aliased OmwatchLocal.RtxFans invocation", () => {
  const qml = fs.readFileSync(path.join(REPO, "RtxFans.qml"), "utf8")
  // It must not depend on the alias name or reach into the panel's scope:
  // everything it needs is either a property the agent binds (bar,
  // panelOpen) or file-internal.
  assert.equal(qml.includes("OmwatchLocal"), false,
    "the component must not mention the alias it is instantiated under")
  const code = qml.split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
  assert.equal(code.includes("root.opened"), false,
    "the component must not read panel scope directly; the agent binds panelOpen")
  assert.equal(code.includes("panelOpen: root.opened"), false,
    "the binding example stays in the comment; the property itself defaults false")
})

test("no xorg-era fan writes remain anywhere in the plugin sources", () => {
  for (const f of ["Panel.qml", "BarWidget.qml", "Model.js", "RtxFans.qml"]) {
    const text = fs.readFileSync(path.join(REPO, f), "utf8")
    for (const needle of ["nvidia-settings", "GPUTargetFanSpeed", "GPUFanControlState",
                          "Coolbits", "DISPLAY:"]) {
      assert.equal(text.includes(needle), false, f + " contains " + needle)
    }
  }
})

test("the tool itself never mentions an xorg writer outside its porting note", () => {
  const text = fs.readFileSync(TOOL, "utf8")
  assert.equal(text.includes("nvidia-settings -c"), false)
  assert.equal(text.includes("[fan:0]/GPUTargetFanSpeed"), false)
})

// ------------------------------------------------------------ report

if (failures.length > 0) {
  console.log("\nomwatch rtx-fans tests: %d passed, %d FAILED\n", passed, failures.length)
  for (const f of failures) {
    console.log("FAIL " + f.name)
    console.log("  " + String(f.error && f.error.message ? f.error.message : f.error)
      .split("\n").join("\n  "))
  }
  process.exit(1)
} else {
  console.log("omwatch rtx-fans tests: all " + passed + " passed")
}
