#!/usr/bin/env bash
# test/fanctl.test.sh — hermetic regression tests for tools/omwatch-fanctl.
#
# Every test runs the helper against a MOCKED sysfs tree and a private state
# dir inside a mktemp scratch dir. Both overrides are always set together
# (the helper refuses a single override when unprivileged, and refuses any
# override when privileged), so these tests can never write real hardware
# or the shared /run state — any attempt would fail on permissions and
# show up as a test failure.
#
# Covered: it8686* seed capture/restore (original-before-first-change,
# preserve across repeated sets and enable=0 at 255, restore mode 1 → raw
# → 2, validate then clear, zero-duty originals); strict gating (amdgpu and
# IT8792 keep bare set/auto and never get state); fail-closed (unreadable
# original, state-save failure, corrupt state, auto without state);
# the enable=2-with-no-state clean no-op (and its enable=1/0 refusal
# siblings); immediate mode revert when a duty write fails after switching
# to manual; atomic state writes (no temp residue); locking; permissions;
# environment rules (privileged refuses overrides, unprivileged needs both).
#
# Run: bash test/fanctl.test.sh
# Deps: bash, coreutils, flock (util-linux). No network, no deploy. One
# guarded `sudo -n` probe exercises the privileged env-refusal (skipped
# where passwordless sudo is unavailable); it never touches hardware.
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FANCTL="$REPO_ROOT/tools/omwatch-fanctl"

if [[ ! -x $FANCTL ]]; then
  echo "helper not found or not executable: $FANCTL" >&2
  exit 1
fi

PASS=0
FAIL=0
CURRENT=""
# mktemp -d honors TMPDIR itself and creates the unique scratch dir 0700.
TMP="$(mktemp -d)"
SYSFS="$TMP/sys/class/hwmon"
STATE="$TMP/state"
export OMWATCH_FANCTL_SYSFS="$SYSFS"
export OMWATCH_FANCTL_STATE="$STATE"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$SYSFS" "$STATE"

CHIP=""
CURRENT_TEST=""
CHIP_NAME="it8686_2005080b"

ok()  { PASS=$((PASS+1)); printf 'ok    %s%s\n' "${CURRENT_TEST:+[$CURRENT_TEST] }" "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL  %s%s\n' "${CURRENT_TEST:+[$CURRENT_TEST] }" "$1"; }

# check <desc> <expected> <actual>
check() {
  if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 — want '$2', got '$3'"; fi
}

check_rc() {  # check_rc <expected-rc>
  check "exit code $1" "$1" "$RC"
}

err_has() {  # err_has <substring>
  if [[ $ERR == *"$1"* ]]; then ok "stderr contains '$1'"; else bad "stderr contains '$1' — got '$ERR'"; fi
}

# new_chip <hwmonX> [name] — start a fresh mock chip
new_chip() {
  CHIP="$SYSFS/$1"
  CHIP_NAME="${2:-it8686_2005080b}"
  mkdir -p "$CHIP"
  printf '%s\n' "$CHIP_NAME" > "$CHIP/name"
}

add_pwm() {  # add_pwm <N> <enable> <duty>
  printf '%s\n' "$2" > "$CHIP/pwm$1_enable"
  printf '%s\n' "$3" > "$CHIP/pwm$1"
}

mock_duty()  { printf '%s\n' "$2" > "$CHIP/pwm$1"; }
mock_enable() { printf '%s\n' "$2" > "$CHIP/pwm$1_enable"; }
mock_duty_val()   { cat "$CHIP/pwm$1"; }
mock_enable_val() { cat "$CHIP/pwm$1_enable"; }

state_path() { printf '%s/%s.pwm%s.duty' "$STATE" "$1" "$2"; }
state_of()   { cat "$(state_path "$1" "$2")" 2>/dev/null || echo "<absent>"; }

# Test isolation: fail-closed state (valid OR corrupt) persists by design,
# so every scenario expecting a fresh capture clears its channel first.
clear_state() { rm -f -- "$(state_path "$1" "$2")"; }

# run_fanctl <args...> — sets OUT, ERR, RC (uses the exported overrides)
run_fanctl() {
  OUT=$("$FANCTL" "$@" 2>"$TMP/stderr")
  RC=$?
  ERR=$(cat "$TMP/stderr")
}

state_perms() { stat -c '%a' "$1" 2>/dev/null || echo "<absent>"; }

# ---------------------------------------------------------------------------
CURRENT_TEST="get-fresh-auto"
new_chip hwmon4
add_pwm 3 2 70
run_fanctl get "$CHIP_NAME" pwm3
check_rc 0
check "get output" "enable=2 pwm=70" "$OUT"

# ---------------------------------------------------------------------------
CURRENT_TEST="set-captures-original"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 240
check_rc 0
check "set output" "enable=1 pwm=240" "$OUT"
check "duty applied" "240" "$(mock_duty_val 3)"
check "mode manual" "1" "$(mock_enable_val 3)"
check "original saved (not applied value)" "70" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="repeated-set-preserves-original"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 240
run_fanctl set "$CHIP_NAME" pwm3 255
check_rc 0
check "set output" "enable=1 pwm=255" "$OUT"
check "original still 70 after repeated sets" "70" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="enable0-at-255-preserves-original"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 240
check_rc 0
# another tool drops the channel to full speed: enable=0, duty jumps to 255
mock_enable 3 0
mock_duty 3 255
run_fanctl set "$CHIP_NAME" pwm3 100
check_rc 0
check "original NOT re-captured from enable=0 at 255" "70" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="auto-restores-original"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 255
check_rc 0
run_fanctl auto "$CHIP_NAME" pwm3
check_rc 0
check "auto output restored" "enable=2 pwm=70" "$OUT"
check "mode back to auto" "2" "$(mock_enable_val 3)"
check "duty back to original" "70" "$(mock_duty_val 3)"
check "state cleared after validated restore" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="amd-set-no-capture-bare-auto"
new_chip hwmon2 amdgpu
add_pwm 1 2 40
run_fanctl set amdgpu pwm1 90
check_rc 0
check "amdgpu set output" "enable=1 pwm=90" "$OUT"
check "amdgpu set captures no state" "<absent>" "$(state_of amdgpu 1)"
run_fanctl auto amdgpu pwm1
check_rc 0
check "amdgpu auto is a bare flip with no state" "enable=2 pwm=90" "$OUT"

# ---------------------------------------------------------------------------
CURRENT_TEST="it8792-set-no-capture-bare-auto"
new_chip hwmon5 it8792_2005080b
add_pwm 1 2 255
run_fanctl set it8792_2005080b pwm1 220
check_rc 0
check "it8792 set output" "enable=1 pwm=220" "$OUT"
check "it8792 set captures no state" "<absent>" "$(state_of it8792_2005080b 1)"
run_fanctl auto it8792_2005080b pwm1
check_rc 0
check "it8792 auto is a bare flip with no state" "enable=2 pwm=220" "$OUT"

# ---------------------------------------------------------------------------
CURRENT_TEST="it8686-auto-no-state-fails-closed"
new_chip hwmon4
# enable=1 (manual) with no saved state: nothing to restore, no right to
# bare-flip — refusal. (enable=2 with no state is the clean no-op below.)
add_pwm 3 1 70
run_fanctl auto "$CHIP_NAME" pwm3
if (( RC != 0 )); then ok "auto without saved state refused"; else bad "auto without saved state refused — rc=$RC"; fi
err_has "refusing auto"
check "mock untouched (mode)" "1" "$(mock_enable_val 3)"
check "mock untouched (duty)" "70" "$(mock_duty_val 3)"
check "no state created by refused auto" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="it8686-auto-no-state-enable0-fails-closed"
new_chip hwmon4
add_pwm 3 0 255
run_fanctl auto "$CHIP_NAME" pwm3
if (( RC != 0 )); then ok "auto without saved state at enable=0 refused"; else bad "auto without saved state at enable=0 refused — rc=$RC"; fi
err_has "refusing auto"
check "mock untouched (mode)" "0" "$(mock_enable_val 3)"
check "mock untouched (duty)" "255" "$(mock_duty_val 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="it8686-auto-already-auto-clean-noop"
new_chip hwmon4
# enable=2 (driver auto) with no saved state: nothing to restore — the
# helper exits 0 cleanly, writes nothing, saves nothing, and still prints
# the standard readback. This is the fancurve daemon's shutdown pass on
# channels it never touched.
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl auto "$CHIP_NAME" pwm3
check_rc 0
check "noop output is the standard readback" "enable=2 pwm=70" "$OUT"
check "noop leaves mode alone" "2" "$(mock_enable_val 3)"
check "noop leaves duty alone" "70" "$(mock_duty_val 3)"
check "noop creates no state" "<absent>" "$(state_of "$CHIP_NAME" 3)"
check "noop stderr is empty" "" "$ERR"

# ---------------------------------------------------------------------------
CURRENT_TEST="first-touch-from-enable0-captures-255"
new_chip hwmon4
add_pwm 3 0 255
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 200
check_rc 0
check "original captured from enable=0 at 255" "255" "$(state_of "$CHIP_NAME" 3)"
run_fanctl auto "$CHIP_NAME" pwm3
check_rc 0
check "restore from enable=0 original" "enable=2 pwm=255" "$OUT"
check "state cleared" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="zero-duty-original"
new_chip hwmon4
add_pwm 4 2 0
clear_state "$CHIP_NAME" 4
run_fanctl set "$CHIP_NAME" pwm4 120
check_rc 0
check "zero original saved" "0" "$(state_of "$CHIP_NAME" 4)"
run_fanctl auto "$CHIP_NAME" pwm4
check_rc 0
check "auto reports restored duty 0" "enable=2 pwm=0" "$OUT"
check "zero original consumed" "<absent>" "$(state_of "$CHIP_NAME" 4)"

# ---------------------------------------------------------------------------
CURRENT_TEST="reject-out-of-range"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 300
check_rc 2
check "no duty write on reject" "70" "$(mock_duty_val 3)"
check "no mode write on reject" "2" "$(mock_enable_val 3)"
check "no state on reject" "<absent>" "$(state_of "$CHIP_NAME" 3)"
err_has "out of range"

# ---------------------------------------------------------------------------
CURRENT_TEST="reject-bad-arguments"
new_chip hwmon4
add_pwm 3 2 70
run_fanctl set "$CHIP_NAME" pwm3 abc
check_rc 2
check "no duty write for non-numeric" "70" "$(mock_duty_val 3)"
run_fanctl set "$CHIP_NAME" pwm3 -5
check_rc 2
run_fanctl set "$CHIP_NAME" pwm3 07
check_rc 2
run_fanctl set "$CHIP_NAME" pwm3
check_rc 2
run_fanctl get "$CHIP_NAME" pwmX
check_rc 2
run_fanctl get "bad/name" pwm3
check_rc 2
run_fanctl get "nosuchchip" pwm3
check_rc 1
run_fanctl get "$CHIP_NAME" pwm9
check_rc 1

# ---------------------------------------------------------------------------
CURRENT_TEST="floor-applies-to-value-not-original"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 10
check_rc 0
check "sub-floor duty floored to 51" "enable=1 pwm=51" "$OUT"
check "original still captured as 70" "70" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="pf-set-enable-readonly"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
chmod 0444 "$CHIP/pwm3_enable"
run_fanctl set "$CHIP_NAME" pwm3 200
if (( RC != 0 )); then ok "nonzero exit on mode write failure"; else bad "nonzero exit on mode write failure — rc=$RC"; fi
check "mock untouched (duty)" "70" "$(mock_duty_val 3)"
check "mock untouched (mode)" "2" "$(mock_enable_val 3)"
check "original kept for retry" "70" "$(state_of "$CHIP_NAME" 3)"
chmod 0644 "$CHIP/pwm3_enable"

# ---------------------------------------------------------------------------
CURRENT_TEST="pf-set-duty-readonly-reverts-mode"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
chmod 0444 "$CHIP/pwm3"
run_fanctl set "$CHIP_NAME" pwm3 200
if (( RC != 0 )); then ok "nonzero exit on duty write failure"; else bad "nonzero exit on duty write failure — rc=$RC"; fi
check "prior mode restored immediately" "2" "$(mock_enable_val 3)"
check "duty unchanged" "70" "$(mock_duty_val 3)"
check "original kept for retry" "70" "$(state_of "$CHIP_NAME" 3)"
err_has "restoring mode"
chmod 0644 "$CHIP/pwm3"

# ---------------------------------------------------------------------------
CURRENT_TEST="pf-set-duty-readonly-amdgpu-reverts-mode"
new_chip hwmon2 amdgpu
add_pwm 1 2 40
chmod 0444 "$CHIP/pwm1"
run_fanctl set amdgpu pwm1 200
if (( RC != 0 )); then ok "nonzero exit on amdgpu duty write failure"; else bad "nonzero exit on amdgpu duty write failure — rc=$RC"; fi
check "prior mode restored immediately" "2" "$(mock_enable_val 1)"
check "duty unchanged" "40" "$(mock_duty_val 1)"
check "no state for amdgpu on failure" "<absent>" "$(state_of amdgpu 1)"
err_has "restoring mode"
chmod 0644 "$CHIP/pwm1"

# ---------------------------------------------------------------------------
CURRENT_TEST="pf-auto-seed-fails-reverts-mode"
new_chip hwmon4
add_pwm 3 2 70
mkdir -p "$STATE"
printf '70\n' > "$(state_path "$CHIP_NAME" 3)"
chmod 0444 "$CHIP/pwm3"
run_fanctl auto "$CHIP_NAME" pwm3
if (( RC != 0 )); then ok "nonzero exit on seed write failure"; else bad "nonzero exit on seed write failure — rc=$RC"; fi
check "mode reverted to pre-call auto" "2" "$(mock_enable_val 3)"
check "duty unchanged" "70" "$(mock_duty_val 3)"
check "state kept on failure" "70" "$(state_of "$CHIP_NAME" 3)"
chmod 0644 "$CHIP/pwm3"

# ---------------------------------------------------------------------------
CURRENT_TEST="pf-auto-mode-write-fails"
new_chip hwmon4
add_pwm 3 2 70
mkdir -p "$STATE"
printf '70\n' > "$(state_path "$CHIP_NAME" 3)"
chmod 0444 "$CHIP/pwm3_enable"
run_fanctl auto "$CHIP_NAME" pwm3
if (( RC != 0 )); then ok "nonzero exit on mode write failure"; else bad "nonzero exit on mode write failure — rc=$RC"; fi
check "mock untouched (mode)" "2" "$(mock_enable_val 3)"
check "mock untouched (duty)" "70" "$(mock_duty_val 3)"
check "state kept on failure" "70" "$(state_of "$CHIP_NAME" 3)"
chmod 0644 "$CHIP/pwm3_enable"

# ---------------------------------------------------------------------------
CURRENT_TEST="auto-from-manual-at-original"
new_chip hwmon4
add_pwm 3 1 70
mkdir -p "$STATE"
printf '70\n' > "$(state_path "$CHIP_NAME" 3)"
run_fanctl auto "$CHIP_NAME" pwm3
check_rc 0
check "idempotent restore output" "enable=2 pwm=70" "$OUT"
check "state cleared" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="corrupt-state-fails-closed"
new_chip hwmon4
add_pwm 3 1 200
mkdir -p "$STATE"
printf 'garbage\n' > "$(state_path "$CHIP_NAME" 3)"
run_fanctl auto "$CHIP_NAME" pwm3
if (( RC != 0 )); then ok "corrupt state refused"; else bad "corrupt state refused — rc=$RC"; fi
err_has "corrupt state"
check "mock untouched (mode)" "1" "$(mock_enable_val 3)"
check "mock untouched (duty)" "200" "$(mock_duty_val 3)"
check "corrupt state kept (never bare-flip past it)" "garbage" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="fail-closed-unreadable-original"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
chmod 000 "$CHIP/pwm3"
run_fanctl set "$CHIP_NAME" pwm3 150
chmod 0644 "$CHIP/pwm3"
if (( RC != 0 )); then ok "unreadable original refused"; else bad "unreadable original refused — rc=$RC"; fi
err_has "refusing manual change"
check "mock untouched (mode)" "2" "$(mock_enable_val 3)"
check "mock untouched (duty)" "70" "$(mock_duty_val 3)"
check "no state on unreadable original" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="fail-closed-state-save"
new_chip hwmon4
add_pwm 3 2 70
mkdir -p "$TMP/ro"
chmod 0500 "$TMP/ro"
# Only the state override differs per call; both overrides are set, so the
# helper runs in test mode and must refuse before any hardware write.
OUT=$(OMWATCH_FANCTL_STATE="$TMP/ro/state" "$FANCTL" set "$CHIP_NAME" pwm3 150 2>"$TMP/stderr")
RC=$?
ERR=$(cat "$TMP/stderr")
chmod 0700 "$TMP/ro"
if (( RC != 0 )); then ok "unwritable state dir refused"; else bad "unwritable state dir refused — rc=$RC"; fi
err_has "cannot create state dir"
check "mock untouched (mode)" "2" "$(mock_enable_val 3)"
check "mock untouched (duty)" "70" "$(mock_duty_val 3)"
check "no state written on save failure" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="chip-gating-isolation"
new_chip hwmon4 it8686_2005080b
add_pwm 3 2 70
clear_state it8686_2005080b 3
new_chip hwmon5 it8792_2005080b
add_pwm 1 2 90
new_chip hwmon2 amdgpu
add_pwm 1 2 40
run_fanctl set it8686_2005080b pwm3 200
check_rc 0
run_fanctl set it8792_2005080b pwm1 220
check_rc 0
run_fanctl set amdgpu pwm1 120
check_rc 0
check "it8686 captured original" "70" "$(state_of it8686_2005080b 3)"
check "it8792 captured nothing" "<absent>" "$(state_of it8792_2005080b 1)"
check "amdgpu captured nothing" "<absent>" "$(state_of amdgpu 1)"
run_fanctl auto it8686_2005080b pwm3
check_rc 0
check "it8686 restored" "enable=2 pwm=70" "$OUT"
check "it8792 still stateless after A restore" "<absent>" "$(state_of it8792_2005080b 1)"
check "amdgpu still stateless after A restore" "<absent>" "$(state_of amdgpu 1)"
run_fanctl auto it8792_2005080b pwm1
check_rc 0
check "it8792 bare flip" "enable=2 pwm=220" "$OUT"
run_fanctl auto amdgpu pwm1
check_rc 0
check "amdgpu bare flip" "enable=2 pwm=120" "$OUT"

# ---------------------------------------------------------------------------
CURRENT_TEST="state-perms-root-only"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 240
check_rc 0
check "state dir mode 700" "700" "$(state_perms "$STATE")"
check "state file mode 600" "600" "$(state_perms "$(state_path "$CHIP_NAME" 3)")"

# ---------------------------------------------------------------------------
CURRENT_TEST="atomic-write-no-residue"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
run_fanctl set "$CHIP_NAME" pwm3 240
check_rc 0
run_fanctl set "$CHIP_NAME" pwm3 180
check_rc 0
run_fanctl auto "$CHIP_NAME" pwm3
check_rc 0
RESIDUE=$(find "$STATE" -maxdepth 1 -name '.tmp.*' | wc -l)
check "no temp residue after atomic saves" "0" "$RESIDUE"
check "state consumed after restore" "<absent>" "$(state_of "$CHIP_NAME" 3)"

# ---------------------------------------------------------------------------
CURRENT_TEST="lock-serializes-mutations"
new_chip hwmon4
add_pwm 3 2 70
clear_state "$CHIP_NAME" 3
mkdir -p "$STATE"
LOCKF="$STATE/$CHIP_NAME.pwm3.lock"
# Holder takes the lock and only releases after 1.5 s; the marker file proves
# the lock is held BEFORE the helper is invoked, so the set below must wait.
( flock -x 9 && touch "$STATE/holder.holds" && sleep 1.5 ) 9>"$LOCKF" &
HOLDER=$!
for _ in $(seq 1 200); do
  [[ -e $STATE/holder.holds ]] && break
  sleep 0.05
done
if [[ -e $STATE/holder.holds ]]; then ok "lock holder provably holds the channel lock"; else bad "lock holder never acquired the lock"; fi
START=$SECONDS
run_fanctl set "$CHIP_NAME" pwm3 240
ELAPSED=$(( SECONDS - START ))
wait "$HOLDER"
rm -f "$STATE/holder.holds"
check_rc 0
check "set output after waiting for lock" "enable=1 pwm=240" "$OUT"
if (( ELAPSED >= 1 )); then ok "set waited for the lock holder"; else bad "set waited for the lock holder — only ${ELAPSED}s"; fi

# ---------------------------------------------------------------------------
CURRENT_TEST="env-gate-unpriv-single-override"
OUT=$( unset OMWATCH_FANCTL_STATE; OMWATCH_FANCTL_SYSFS="$SYSFS" "$FANCTL" get it8686_2005080b pwm3 2>"$TMP/stderr" )
RC=$?
ERR=$(cat "$TMP/stderr")
check_rc 2
err_has "BOTH"
OUT=$( unset OMWATCH_FANCTL_SYSFS; OMWATCH_FANCTL_STATE="$STATE" "$FANCTL" get it8686_2005080b pwm3 2>"$TMP/stderr" )
RC=$?
ERR=$(cat "$TMP/stderr")
check_rc 2
err_has "BOTH"

# ---------------------------------------------------------------------------
CURRENT_TEST="env-gate-privileged-refuses-overrides"
if sudo -n true 2>/dev/null; then
  # Root with overrides must be refused before anything is read or written;
  # this never touches real hardware (the refusal is the first action).
  OUT=$(sudo -n env OMWATCH_FANCTL_SYSFS="$SYSFS" OMWATCH_FANCTL_STATE="$STATE" "$FANCTL" get it8686_2005080b pwm3 2>"$TMP/stderr")
  RC=$?
  ERR=$(cat "$TMP/stderr")
  check_rc 2
  err_has "privileged"
else
  ok "privileged refusal (skipped: no passwordless sudo)"
fi

# ---------------------------------------------------------------------------
CURRENT_TEST="real-sysfs-reachable-only-through-override"
new_chip hwmon4
add_pwm 3 2 70
# The helper must resolve chips ONLY under OMWATCH_FANCTL_SYSFS: a name that
# exists in real /sys but not in the mock must stay "not found" in tests.
if [[ -d /sys/class/hwmon ]]; then
  REAL_NAME=""
  for d in /sys/class/hwmon/hwmon*; do
    if [[ -r $d/name ]]; then REAL_NAME=$(cat "$d/name"); break; fi
  done
  if [[ -n $REAL_NAME ]]; then
    run_fanctl get "$REAL_NAME" pwm1
    check "real chip name not visible without mock" "1" "$RC"
  else
    ok "no real hwmon readable to compare (skipped)"
  fi
else
  ok "no real /sys/class/hwmon to compare (skipped)"
fi

# ---------------------------------------------------------------------------
echo
echo "passed: $PASS  failed: $FAIL"
if (( FAIL > 0 )); then
  exit 1
fi
exit 0
