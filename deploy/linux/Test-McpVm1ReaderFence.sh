#!/usr/bin/env bash
# Real PID 1 on a disposable GitHub-hosted VM only. The two reader fixtures
# just sleep. They have no production code, credentials, network or ledger.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${RUNNER_OS:-}" == Linux && "$(id -u)" != 0 ]]
[[ "${EXPECTED_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$EXPECTED_HEAD_SHA" ]]
[[ "$(cat /proc/1/comm)" == systemd && "$(hostname)" != mcp-access-stack &&
   "$(hostname)" != mcp-access-stack-free-2 ]]
sudo -n env -i PATH=/usr/bin:/bin LANG=C LC_ALL=C /usr/bin/python3 -I -B - "$PWD" <<'PY'
import os
from pathlib import Path
import socket
import subprocess
import sys
from unittest.mock import patch

assert __debug__ and socket.gethostname() not in ("mcp-access-stack", "mcp-access-stack-free-2")
assert os.getuid() == os.getgid() == 0
os.umask(0o077)
sys.path.insert(0, str(Path(sys.argv[1]) / "tooling"))
from vm1_reader_units import API, CHANNEL, DIRECTORY, ReaderUnits, UNITS, reversal_rows
from vm1_provision import exists, write_new
from vm1_package import STATIC_PINS
from vm1_authority import digest

def system(*args, allowed=(0,)):
    result = subprocess.run(["/usr/bin/systemctl", *args], stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=40, text=True)
    assert result.returncode in allowed, (args[0], result.returncode)
    return result.stdout.strip()

def property_of(name, prop):
    return system("show", "--property="+prop, "--value", "--", name)

target = "mcp-vm1-reader-witness.target"
for name in (*UNITS, target):
    assert property_of(name, "LoadState") == "not-found"
    assert not any(exists(DIRECTORY / path) for path in
                   (name, name+".d", "multi-user.target.wants/"+name))

test_unit = b"""[Unit]
Description=Disposable inert VM1 reader proof

[Service]
Type=simple
DynamicUser=yes
NoNewPrivileges=yes
PrivateNetwork=yes
ExecStart=/usr/bin/sleep 300

[Install]
WantedBy=multi-user.target
"""
for name in UNITS:
    write_new(DIRECTORY / name, test_unit, 0o644)
both = " ".join(UNITS)
write_new(DIRECTORY / target, ("[Unit]\nDescription=Disposable dependency witness\nWants=" +
          both + "\nAfter=" + both + "\n").encode(), 0o644)
system("enable", "--", *UNITS)
scope = "39643ce9-3247-428e-a124-da7fd57d196d", "3"*64, ReaderUnits.boot_id()
def fixture_lease(op, pin, boot, effect):
    return (op, pin, boot) == scope and effect in {
        "fence", "unfence", "stop_api", "stop_channel", "start_previous_api", "start_previous_channel",
        "release_api", "release_channel", "start_api", "start_channel", "protect_reversal"}

# Only the two fixture byte hashes and the maintenance lease are synthetic.
# systemctl, unit paths, PID state, jobs, drop-ins and boot ID come from the kernel and PID 1.
with patch.dict(STATIC_PINS, {n: digest(test_unit) for n in UNITS}):
    reader = ReaderUnits(*scope, fixture_lease)
    assert not reader.units_fenced()
    reader.start_previous_api()
    reader.start_previous_channel()
    reader.stop_channel()
    reader.stop_api()
    reader.fence_units()
    reader.fence_units()
    assert reader.units_fenced()
    system("daemon-reload")
    assert reader.units_fenced()
    for name in UNITS:
        system("start", "--", name, allowed=(1, 4, 5))
        assert reader.observe(name) == "inactive"
    before = [int(property_of(name, "ConditionTimestampMonotonic")) for name in UNITS]
    system("start", "--", target)
    for name, stamp in zip(UNITS, before):
        assert reader.observe(name) == "inactive"
        assert property_of(name, "ConditionResult") == "no"
        assert int(property_of(name, "ConditionTimestampMonotonic")) > stamp
    print("VM1_BOOT_FENCE manual=refused dependency=condition_false inactive=2")
    system("stop", "--", target)
    reader.unfence_units()
    reader.unfence_units()
    assert not reader.units_fenced()
    reader.start_previous_api()
    reader.start_previous_channel()
    assert all(reader.observe(name) == "active" for name in UNITS)
    reader.stop_channel()
    reader.stop_api()
    print("VM1_BOOT_FENCE release=verified restart_order=api_then_channel")
    reader.fence_units()
    reader.release_one(API)
    reader.start_released_api()
    system("start", "--", CHANNEL, allowed=(1, 4, 5))
    assert reader.observe(API) == "active" and reader.observe(CHANNEL) == "inactive"
    assert reader.path(CHANNEL).exists()
    reader.stop_released_api(channel_fenced=True)
    reader.fence_units()
    reader.release_one(API)
    reader.start_released_api()
    reader.release_one(CHANNEL)
    reader.start_released_channel()
    assert all(reader.observe(name) == "active" for name in UNITS)
    print("VM1_HANDOVER channel_held=true api_only_stop=true ordered_release=true")
    # The same PID 1 must retain the live invocations while loading both
    # guards. A return cannot create a gap between the two stop commands.
    live = reader._pair()
    with reader.protect_reversal(live):
        protected = reversal_rows(reader)
        for current, original in zip(protected, live):
            assert current[:3] == ("active", True, True) and current[3:] == original[3:]
        reader.stop_channel()
        assert reversal_rows(reader)[0] == protected[0]
        system("start", "--", CHANNEL, allowed=(1, 4, 5))
        assert reader.observe(CHANNEL) == "inactive"
        reader.stop_released_api(channel_fenced=True)
    assert reader.units_fenced()
    system("start", "--", target)
    for name in UNITS:
        assert reader.observe(name) == "inactive" and property_of(name, "ConditionResult") == "no"
    system("stop", "--", target)
    reader.release_one(API)
    reader.start_released_api()
    reader.release_one(CHANNEL)
    reader.stop_released_api(channel_fenced=False)
    assert not reader.units_fenced()
    print("VM1_RETURN_FENCE pinned_invocations=true both_protected_before_stop=true dependency=condition_false")
    system("disable", "--", *UNITS)
    for name in UNITS:
        reader.path(name).parent.rmdir()
    for name in (*UNITS, target):
        (DIRECTORY / name).unlink()
    system("daemon-reload")
    assert all(property_of(n, "LoadState") == "not-found" for n in (*UNITS, target))
    print("VM1_BOOT_FENCE cleanup=verified")
PY
