#!/usr/bin/env python3
# test/fancurve.test.py — unit tests for tools/omwatch-fancurve's pure
# curve math and config layer:
#
#   python3 test/fancurve.test.py
#
# Everything exercised here is importable without touching sysfs, sensors,
# NVML or any subprocess: staging (stage_value), the 3 C hysteresis gate
# (evaluate_curve / stage_edges), the duty conversion with the fanctl
# stall floor (percent_to_duty), the default quiet-first config and its
# validation (default_config / validate_config), the sensors -j spec
# resolution including the Samsung 970 EVO's -15 C NAND offset
# (resolve_sensor_temp), and the on-disk config round trip (atomic default
# write, load, reload refusal on a corrupt file). The daemon's write paths
# are deliberately NOT tested here — they run real helpers against real
# fans and belong to physical step-testing, not unit tests.

import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOL = os.path.join(REPO, "tools", "omwatch-fancurve")

if not os.path.exists(TOOL):
    print("tool not found: %s" % TOOL, file=sys.stderr)
    sys.exit(1)

# The tool has no .py extension, so the source loader is named explicitly.
_loader = importlib.machinery.SourceFileLoader("omwatch_fancurve", TOOL)
_spec = importlib.util.spec_from_loader("omwatch_fancurve", _loader)
assert _spec is not None and _spec.loader is not None, "loader setup"
fc = importlib.util.module_from_spec(_spec)
_loader.exec_module(fc)

passed = 0
failures = []


def test(name, fn):
    global passed
    try:
        fn()
        passed += 1
        print("ok    %s" % name)
    except AssertionError as error:
        failures.append((name, error))
        print("FAIL  %s — %s" % (name, error))
    except Exception as error:  # a crash is a failure like any other
        failures.append((name, error))
        print("FAIL  %s — %r" % (name, error))


def eq(got, want, what=""):
    assert got == want, "%s got %r, want %r" % (what, got, want)


def raises_assert(fn):
    try:
        fn()
    except AssertionError:
        return
    raise AssertionError("expected an assertion failure")


# Three stages shared by most vectors: <=40C 30%, <=55C 50%, <=70C 80%,
# hotter than 70C stays on the hottest stage's value.
STAGES = [
    {"maxC": 40, "percent": 30},
    {"maxC": 55, "percent": 50},
    {"maxC": 70, "percent": 80},
]


def ev(temp, current=None, since=0, hyst=3.0, resync=120.0, stages=None):
    # since defaults to 0 so the gate vectors exercise the hysteresis; the
    # None-means-resynced fallback gets its own explicit test below.
    return fc.evaluate_curve(temp, stages or STAGES, current=current,
                             seconds_since_change=since, hysteresis_c=hyst,
                             resync_s=resync)


# ------------------------------------------------------------ staging

def test_stage_value_bands():
    eq(fc.stage_value(20, STAGES), 30, "coldest band")
    eq(fc.stage_value(40, STAGES), 30, "threshold is inclusive")
    eq(fc.stage_value(40.1, STAGES), 50, "just above the boundary")
    eq(fc.stage_value(55, STAGES), 50, "second boundary inclusive")
    eq(fc.stage_value(55.5, STAGES), 80, "third band")
    eq(fc.stage_value(70, STAGES), 80, "last boundary inclusive")
    eq(fc.stage_value(95, STAGES), 80, "hotter than last stays hottest stage")
    eq(fc.stage_value(10, [{"maxC": 50, "percent": 45}]), 45,
       "single stage applies everywhere")


def test_stage_edges():
    edges = fc.stage_edges(STAGES)
    eq(edges[30], (None, 40), "coldest stage has no lower edge")
    eq(edges[50], (40, 55), "middle stage edges are its neighbors")
    eq(edges[80], (55, None), "hottest stage has no upper edge")


# ---------------------------------------------------------- hysteresis

def test_gate_initial_and_noop():
    eq(ev(35), 30, "fresh engage applies the coldest stage immediately")
    eq(ev(35, current=30), None, "same target never rewrites")
    eq(ev(70, current=80), None, "hottest holding stays")


def test_gate_heating_needs_full_crossing():
    # 30 -> 50 crosses the 40C boundary: needs >= 43C.
    eq(ev(40, current=30), None, "at the boundary: hold")
    eq(ev(42, current=30), None, "1C past: hold")
    eq(ev(42.9, current=30), None, "just under: hold")
    eq(ev(43, current=30), 50, "3C past the boundary: apply")
    eq(ev(60, current=30), 80, "far past: apply straight to the target stage")


def test_gate_cooling_needs_full_crossing():
    # 50 -> 30 crosses the 40C boundary: needs <= 37C.
    eq(ev(40, current=50), None, "at the boundary: hold")
    eq(ev(38, current=50), None, "2C under: hold")
    eq(ev(37, current=50), 30, "3C under the boundary: apply")
    eq(ev(30, current=50), 30, "well under: apply")


def test_gate_hot_to_middle():
    # The gate looks at the CURRENT stage's boundary, not the target's.
    # Cooling 80 -> 50: current 80's low edge is 55, so needs <= 52C.
    eq(ev(54, current=80), None, "hold one degree short of 55-3")
    eq(ev(52, current=80), 50, "3C under the current band's low edge: apply")
    # Heating 50 -> 80: current 50's high edge is 55, so needs >= 58C.
    eq(ev(57, current=50), None, "hold under 55+3")
    eq(ev(58, current=50), 80, "3C over the current band's high edge: apply")
    # Jumping stages is fine: from the coldest band, one crossing past
    # 40+3 applies whatever stage the temperature now resolves to.
    eq(ev(60, current=30, since=0), 80,
       "past the first boundary the target may jump two stages")
    eq(ev(43, current=30, since=0), 50, "43C sits in the 55-band: apply it")


def test_gate_resync_and_unknown():
    eq(ev(41, current=30, since=30), None,
       "inside the resync window without the crossing: hold")
    eq(ev(41, current=30, since=130), 50,
       "past the resync window: apply without the crossing")
    eq(ev(41, current=30, since=None), 50,
       "no last-change time: treat as resynced")
    eq(ev(41, current=65, since=0), 50,
       "unknown commanded value: recover control immediately")


def test_gate_hysteresis_width_is_configurable():
    eq(ev(41.5, current=30, hyst=1.5), 50, "a wider-configured 1.5C gate")
    eq(ev(41, current=30, hyst=5), None, "a 5C gate holds past 3C")


def test_gate_duplicate_percent_stages_collapse():
    stages = [
        {"maxC": 40, "percent": 30},
        {"maxC": 55, "percent": 30},
        {"maxC": 70, "percent": 80},
    ]
    eq(fc.stage_value(45, stages), 30, "merged band still resolves")
    eq(fc.evaluate_curve(45, stages, current=30), None,
       "merged band: same target is a no-op")
    eq(fc.evaluate_curve(58, stages, current=30, seconds_since_change=0,
                         hysteresis_c=3.0, resync_s=120.0), 80,
       "leaving the merged band upward still gates on 55+3")
    eq(fc.evaluate_curve(44, stages, current=80, seconds_since_change=0,
                         hysteresis_c=3.0, resync_s=120.0), 30,
       "falling into the merged band gates on 55-3 (last wins)")


# ------------------------------------------------------ duty conversion

def test_percent_to_duty():
    eq(fc.percent_to_duty(100), 255, "100% is full duty")
    eq(fc.percent_to_duty(50), 127, "50% floors to raw 127")
    eq(fc.percent_to_duty(30), 76, "30% is raw 76")
    eq(fc.percent_to_duty(0), fc.DUTY_FLOOR, "0% clamps to the 51 stall floor")
    eq(fc.percent_to_duty(10), fc.DUTY_FLOOR,
       "anything under the 20% floor lands on 51")
    eq(fc.percent_to_duty(120), 255, "over 100% clamps to full duty")
    eq(fc.percent_to_duty(-5), fc.DUTY_FLOOR, "negative clamps to the floor")
    assert fc.DUTY_FLOOR == 51, "the stall floor matches omwatch-fanctl's 51"


# ------------------------------------------------------- default config

def named(cfg, name):
    for ch in cfg["channels"]:
        if ch["name"] == name:
            return ch
    raise AssertionError("no channel named %s" % name)


def test_default_config_shape():
    cfg = fc.default_config()
    eq(cfg["schema"], 1, "schema")
    eq(cfg["pollSeconds"], 3, "poll cadence")
    eq(cfg["hysteresisC"], 3.0, "the 3 C hysteresis")
    eq(cfg["resyncSeconds"], 120, "resync window")
    names = [ch["name"] for ch in cfg["channels"]]
    eq(names, ["cpu-cooler-other", "cpu-cooler-rear", "nvme-crucial",
               "case-hub", "rx580", "rtx-3090", "k80-nidec"],
       "channel roster in wiring order")


def test_default_config_matches_hardware():
    cfg = fc.default_config()
    eq(named(cfg, "cpu-cooler-other")["chip"], "it8686_2005080b", "it8686 chip")
    eq(named(cfg, "cpu-cooler-other")["pwm"], "pwm1", "cpu other head")
    eq(named(cfg, "cpu-cooler-rear")["pwm"], "pwm5", "cpu rear head")
    eq(named(cfg, "nvme-crucial")["pwm"], "pwm2", "crucial nvme channel")
    eq(named(cfg, "case-hub")["pwm"], "pwm3", "case hub channel")
    eq(named(cfg, "rx580")["chip"], "amdgpu", "rx 580 chip")
    eq(named(cfg, "rx580")["pwm"], "pwm1", "rx 580 pwm")
    k80 = named(cfg, "k80-nidec")
    eq(k80["chip"], "it8792_2005080b", "it8792 chip")
    eq(k80["pwm"], "pwm1", "k80 pwm")
    eq(k80["enabled"], False, "k80 ships disabled behind the unverified quirk")
    assert k80.get("note"), "k80 carries the step-test warning"


def test_default_config_sensors():
    cfg = fc.default_config()
    cpu = named(cfg, "cpu-cooler-other")["sensor"]
    eq(cpu, {"chip": "coretemp", "label": "Package id 0"}, "cpu package sensor")
    eq(named(cfg, "nvme-crucial")["sensor"], {"chip": "nvme-pci-0100", "max": True},
       "crucial takes the chip max")
    eq(named(cfg, "rx580")["sensor"], {"chip": "amdgpu", "label": "edge"},
       "rx 580 edge sensor")
    hub = named(cfg, "case-hub")["sensor"]
    subs = hub.get("maxOf") or []
    samsung = [s for s in subs if s.get("chip") == "nvme-pci-0800"]
    eq(len(samsung), 1, "samsung 970 evo contributes exactly once")
    eq(samsung[0].get("offsetC"), -15, "samsung carries the -15 C NAND offset")
    eq(samsung[0].get("label"), "Sensor 2", "samsung reads Sensor 2")
    k80subs = [s for s in subs if s.get("source") == "omwatch-k80"]
    eq(len(k80subs), 1, "the k80 dies contribute to the case-hub max")
    eq(k80subs[0].get("die"), 0, "case-hub reads k80 die 0")
    rtx = named(cfg, "rtx-3090")
    eq(rtx["sensor"].get("source"), "rtx-status", "3090 reads its own status")
    eq(rtx["kind"], "rtx", "3090 is the rtx kind")
    eq(named(cfg, "k80-nidec")["sensor"].get("source"), "omwatch-k80",
       "k80 reads through the k80 helper")


def test_default_config_quiet_first_and_valid():
    cfg = fc.default_config()
    for ch in cfg["channels"]:
        stages = ch["stages"]
        percents = [s["percent"] for s in stages]
        maxcs = [s["maxC"] for s in stages]
        assert percents == sorted(percents), (
            "%s: percents must rise with temperature (quiet-first)" % ch["name"])
        assert maxcs == sorted(maxcs), "%s: thresholds must ascend" % ch["name"]
        assert percents[0] <= 40, (
            "%s: coldest stage must be quiet (got %g%%)"
            % (ch["name"], percents[0]))
        if ch["kind"] == "rtx":
            assert all(30 <= p <= 100 for p in percents), (
                "%s: rtx percents inside the 30-100 bounds" % ch["name"])
    eq(fc.validate_config(cfg), None, "the default config validates clean")
    json.dumps(cfg)  # must be JSON-serializable for the config file


# ------------------------------------------------------- config validation

def base_cfg():
    return {
        "schema": 1,
        "pollSeconds": 3,
        "hysteresisC": 3.0,
        "resyncSeconds": 120,
        "channels": [
            {"name": "c1", "kind": "hwmon", "chip": "it8686_2005080b",
             "pwm": "pwm3", "enabled": True,
             "sensor": {"chip": "coretemp", "label": "Package id 0"},
             "stages": [{"maxC": 40, "percent": 30},
                        {"maxC": 60, "percent": 60}]},
        ],
    }


def rejects(mutate, why):
    cfg = base_cfg()
    mutate(cfg)
    err = fc.validate_config(cfg)
    assert isinstance(err, str) and err, "%s: want an error, got %r" % (why, err)


def test_validate_accepts_good_config():
    eq(fc.validate_config(base_cfg()), None, "minimal config validates")
    eq(fc.validate_config(fc.default_config()), None, "default validates")


def test_validate_rejects_bad_configs():
    rejects(lambda c: c.update(schema=2), "wrong schema")
    rejects(lambda c: c.update(pollSeconds=0), "poll too fast")
    rejects(lambda c: c.update(pollSeconds=61), "poll too slow")
    rejects(lambda c: c.update(hysteresisC=0), "hysteresis too small")
    rejects(lambda c: c.update(resyncSeconds=5), "resync too short")
    rejects(lambda c: c.update(channels=[]), "empty channels")
    rejects(lambda c: c["channels"][0].update(
        stages=[{"maxC": 60, "percent": 30}, {"maxC": 40, "percent": 60}]),
        "descending thresholds")
    rejects(lambda c: c["channels"][0].update(
        stages=[{"maxC": 40, "percent": 30}, {"maxC": 40, "percent": 60}]),
        "duplicate thresholds")
    rejects(lambda c: c["channels"][0].update(
        stages=[{"maxC": 40, "percent": 120}]), "percent over 100")
    rejects(lambda c: c["channels"][0].update(pwm="pwmX"), "bad pwm name")
    rejects(lambda c: c["channels"][0].update(chip="it 8686"), "bad chip name")
    rejects(lambda c: c["channels"][0].update(name="C 1"), "bad channel name")
    rejects(lambda c: c["channels"].append(c["channels"][0]), "duplicate names")
    rejects(lambda c: c["channels"][0].pop("sensor"), "enabled without sensor")


def test_validate_rtx_bounds_and_optional_sensor():
    cfg = base_cfg()
    cfg["channels"] = [{
        "name": "rtx", "kind": "rtx", "enabled": True,
        "sensor": {"source": "rtx-status"},
        "stages": [{"maxC": 50, "percent": 30}, {"maxC": 70, "percent": 100}],
    }]
    eq(fc.validate_config(cfg), None, "rtx bounds accepted")
    cfg["channels"][0]["stages"][0]["percent"] = 20
    assert fc.validate_config(cfg), "rtx percent under 30 rejected"
    cfg["channels"][0]["stages"][0]["percent"] = 30
    cfg["channels"][0].pop("sensor")
    eq(fc.validate_config(cfg), None, "rtx sensor is optional (kind implies it)")
    cfg["channels"][0]["sensor"] = {"source": "mystery-probe"}
    assert fc.validate_config(cfg), "unknown sensor source rejected"


# ------------------------------------------------------ sensor resolution

SENSORS_MAP = {
    "coretemp": {
        "Package id 0": {"temp1_input": 45.0},
        "Core 0": {"temp2_input": 44.0},
    },
    "amdgpu": {
        "edge": {"temp1_input": 38.0},
        "junction": {"temp2_input": 55.0},
    },
    "nvme-pci-0100": {
        "Composite": {"temp1_input": 41.0},
    },
    "nvme-pci-0800": {
        "Composite": {"temp1_input": 31.2},
        "Sensor 1": {"temp2_input": 33.4},
        "Sensor 2": {"temp3_input": 48.5},
    },
}


def test_resolve_simple_and_max():
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"chip": "coretemp",
                                            "label": "Package id 0"}), 45.0,
       "cpu package reading")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"chip": "amdgpu",
                                            "label": "edge"}), 38.0, "edge")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"chip": "nvme-pci-0100",
                                            "max": True}), 41.0,
       "single-label max")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"chip": "nvme-pci-0800",
                                            "max": True}), 48.5,
       "max across every label of the chip")


def test_resolve_offset_and_maxof():
    spec = {"chip": "nvme-pci-0800", "label": "Sensor 2", "offsetC": -15}
    eq(fc.resolve_sensor_temp(SENSORS_MAP, spec), 33.5,
       "samsung Sensor 2 with the -15 C NAND offset")
    hub = {"maxOf": [
        {"chip": "coretemp", "label": "Package id 0"},
        {"chip": "nvme-pci-0100", "max": True},
        {"chip": "nvme-pci-0800", "label": "Sensor 2", "offsetC": -15},
        {"chip": "amdgpu", "label": "edge"},
    ]}
    # contributors: 45.0, 41.0, 33.5, 38.0 -> 45.0
    eq(fc.resolve_sensor_temp(SENSORS_MAP, hub), 45.0,
       "case-hub max takes the hottest contributor after offsets")
    hot_gpu = dict(SENSORS_MAP)
    hot_gpu["amdgpu"] = {"edge": {"temp1_input": 62.0}}
    eq(fc.resolve_sensor_temp(hot_gpu, hub), 62.0,
       "a hot GPU edge leads the case-hub max")


def test_resolve_k80_inside_maxof():
    hub = {"maxOf": [
        {"chip": "coretemp", "label": "Package id 0"},
        {"source": "omwatch-k80", "die": 0},
    ]}
    eq(fc.resolve_sensor_temp(SENSORS_MAP, hub, {"omwatch-k80": 72.0}), 72.0,
       "a hot k80 die leads the case-hub max")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, hub, {"omwatch-k80": 30.0}), 45.0,
       "the cpu package leads when the k80 is cooler")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, hub, {"omwatch-k80": None}), 45.0,
       "an unreadable k80 (fell off the bus) is skipped like a missing chip")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, hub, None), 45.0,
       "no sources dict still resolves the hwmon contributors")
    die1 = {"maxOf": [{"source": "omwatch-k80", "die": 1}]}
    eq(fc.resolve_sensor_temp(SENSORS_MAP, die1, {"omwatch-k80": 72.0}), None,
       "only die 0 is sampled by the daemon")


def test_sensor_uses_k80_detects_nested():
    assert fc.sensor_uses_k80({"source": "omwatch-k80", "die": 0})
    assert fc.sensor_uses_k80({"maxOf": [
        {"chip": "coretemp", "label": "Package id 0"},
        {"source": "omwatch-k80", "die": 0},
    ]})
    assert not fc.sensor_uses_k80({"chip": "coretemp", "label": "Package id 0"})
    assert not fc.sensor_uses_k80(None)


def test_resolve_missing_sources():
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"chip": "nope",
                                            "label": "Package id 0"}), None,
       "missing chip")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"chip": "coretemp",
                                            "label": "Nope"}), None,
       "missing label")
    eq(fc.resolve_sensor_temp({}, {"chip": "coretemp", "max": True}), None,
       "empty sensors map")
    eq(fc.resolve_sensor_temp(None, {"chip": "coretemp", "max": True}), None,
       "no sensors map at all")
    eq(fc.resolve_sensor_temp(SENSORS_MAP, {"source": "omwatch-k80"}), None,
       "non-sensors sources resolve through the caller, not this function")


# --------------------------------------------------------- config on disk

def test_default_config_round_trip():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "fan-curves.json")
        eq(fc.write_default_config(path), None, "default write succeeds")
        cfg, err = fc.load_config(path, create=False)
        eq(err, None, "round trip loads")
        eq(cfg["schema"], 1, "written config parses")
        eq(fc.validate_config(cfg), None, "written config validates")
        mode = os.stat(path).st_mode & 0o777
        eq(mode, 0o644, "config lands 0644")
        residue = [f for f in os.listdir(tmp) if f.startswith(".fan-curves.")]
        eq(residue, [], "no temp residue after the atomic write")


def test_load_config_creates_default_when_missing():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "sub", "fan-curves.json")
        cfg, err = fc.load_config(path, create=True)
        eq(err, None, "create=True writes the default into a new dir")
        eq(len(cfg["channels"]), 7, "the full default roster")
        eq(fc.load_config(path, create=False), (cfg, None),
           "second load reads the same file")


def test_load_config_reports_problems():
    with tempfile.TemporaryDirectory() as tmp:
        bad = os.path.join(tmp, "bad.json")
        with open(bad, "w") as fh:
            fh.write("{not json")
        cfg, err = fc.load_config(bad, create=False)
        eq(cfg, None, "unparsable config yields None")
        assert "parse" in err, "unparsable config names the problem"
        wrong = os.path.join(tmp, "wrong.json")
        with open(wrong, "w") as fh:
            json.dump({"schema": 99}, fh)
        cfg, err = fc.load_config(wrong, create=False)
        eq(cfg, None, "wrong schema yields None")
        assert "schema" in err, "wrong schema names the problem"


# ------------------------------------------------------- stall detection

def test_read_hwmon_rpm_reads_and_handles_missing():
    with tempfile.TemporaryDirectory() as tmp:
        h = os.path.join(tmp, "hwmon5")
        os.makedirs(h)
        with open(os.path.join(h, "name"), "w") as fh:
            fh.write("it8792_2005080b\n")
        with open(os.path.join(h, "fan1_input"), "w") as fh:
            fh.write("8881\n")
        eq(fc.read_hwmon_rpm("it8792_2005080b", "pwm1", sysfs_root=tmp), 8881,
           "reads matching hwmon fanN_input")
        eq(fc.read_hwmon_rpm("it8792_2005080b", "pwm2", sysfs_root=tmp), None,
           "missing fan2_input returns None")
        eq(fc.read_hwmon_rpm("nope", "pwm1", sysfs_root=tmp), None,
           "unknown chip returns None")
        eq(fc.read_hwmon_rpm("it8792_2005080b", "bad", sysfs_root=tmp), None,
           "invalid pwm name returns None")


def test_check_fan_stall_requires_prior_spin():
    st = {"target": 55}
    for t in range(10):
        eq(fc.check_fan_stall(st, 0, now=float(t * 3)), False,
           "fan that never spun (no tach) never triggers stall")


def test_check_fan_stall_triggers_after_threshold_and_respects_cooldown():
    st = {"target": 55}
    eq(fc.check_fan_stall(st, 8800, now=0.0), False, "spinning arms guard")
    eq(fc.check_fan_stall(st, 0, now=3.0), False, "1st zero tick holds")
    eq(fc.check_fan_stall(st, 0, now=6.0), False, "2nd zero tick holds")
    eq(fc.check_fan_stall(st, 0, now=9.0), True, "3rd zero tick triggers recovery")
    eq(fc.check_fan_stall(st, 0, now=12.0), False, "cooldown suppresses immediate retry")
    eq(fc.check_fan_stall(st, 0, now=39.0), True, "cooldown elapsed allows retry")


def test_check_fan_stall_resets_when_spin_returns():
    st = {"target": 55}
    fc.check_fan_stall(st, 8800, now=0.0)
    fc.check_fan_stall(st, 0, now=3.0)
    fc.check_fan_stall(st, 0, now=6.0)
    eq(fc.check_fan_stall(st, 8500, now=9.0), False, "spin return clears zeroTicks")
    eq(st["zeroTicks"], 0, "zeroTicks reset to 0")
    eq(fc.check_fan_stall(st, 0, now=12.0), False, "single blip after reset holds")


# ----------------------------------------------------------------- main

def main():
    tests = [(name, fn) for name, fn in sorted(globals().items())
             if name.startswith("test_") and callable(fn)]
    for name, fn in tests:
        test(name, fn)
    print()
    print("passed: %d  failed: %d" % (passed, len(failures)))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
