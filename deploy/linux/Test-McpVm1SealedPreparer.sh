#!/usr/bin/env bash
# Real PID 1 proof of the sealed preparer unit. It occupies fixed names, so it
# only runs on a disposable GitHub-hosted runner, never on a product host.
# A failed run leaves the fixture in place; the runner is discarded with it.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${RUNNER_OS:-}" == Linux && "$(id -u)" != 0 ]]
[[ "${EXPECTED_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$EXPECTED_HEAD_SHA" ]]
test "$(cat /proc/1/comm)" = systemd
[[ "$(hostname)" != mcp-access-stack && "$(hostname)" != mcp-access-stack-free-2 ]]
node -e 'if (process.versions.node.split(".")[0] !== "26") process.exit(1)'
node_bin="$(readlink -f "$(command -v node)")"

unit=mcp-v3-oracle-sealed-preparer.service
unit_file="/etc/systemd/system/$unit"
sealed=/var/lib/mcp-vm1-sealed-input
worker=/usr/local/libexec/mcp-vm1-sealed-preparer
authority=/etc/mcp-vm2-release-authority
fixture=/run/mcp-vm1-install-proof
for path in "$sealed" "$worker" "$authority" "$unit_file" "$unit_file.d" "$fixture"; do
  sudo -n test ! -e "$path"
  sudo -n test ! -L "$path"
done
[[ "$(sudo -n systemctl show -p LoadState --value "$unit")" == not-found ]]

work="$(mktemp -d "${RUNNER_TEMP:?}/mcp-sealed-preparer.XXXXXXXX")"
# The worker only hashes the archive, so any bytes exercise the unit.
head -c 1048576 /dev/urandom > "$work/archive.tar.gz"
good="$(sha256sum -- "$work/archive.tar.gz" | cut -d ' ' -f1)"
printf '%s\n' 'public harmless CI file' > "$work/witness"

sudo -n install -d -m 0755 -- /usr/local/libexec "$authority"
sudo -n install -d -m 0700 -- "$fixture" "$fixture/state"
sudo -n install -m 0444 -- "$work/witness" "$authority/runner-fixture"
sudo -n install -m 0755 -- "$node_bin" "$fixture/node"
sudo -n install -m 0644 -- deploy/linux/mcp-v3-oracle-sealed-maintenance-deny.rules \
  "$fixture/01-mcp-v3-oracle-runtime-maintenance.rules"
sudo -n install -m 0644 -- deploy/linux/mcp-v3-oracle-read-api.service \
  deploy/linux/mcp-v3-update-control-oracle-channel.service "$fixture/"

# Exercise the production filesystem transaction and PID 1. The VM1 reader
# identities, their files and the negative policy are isolated witnesses.
provision() {
  sudo -n env -i PATH=/usr/bin:/bin LANG=C LC_ALL=C /usr/bin/python3 -I -B - "$PWD" "$1" <<'PY'
from pathlib import Path
import socket
import sys
assert socket.gethostname() not in ("mcp-access-stack", "mcp-access-stack-free-2")
repo, action = Path(sys.argv[1]), sys.argv[2]
sys.path.insert(0, str(repo / "tooling"))
from vm1_provision import API, CHANNEL, Manager, PAYLOAD, POLICY, Provision, UNIT

class Disposable(Manager):
    def readers(self):
        return ("api-fixture", "channel-fixture")

fixture = Path("/run/mcp-vm1-install-proof")
data = {name: (repo / ("deploy/linux" if name == UNIT else "tooling") / name).read_bytes() for name in PAYLOAD}
tx = Provision(Path("/"), data, Disposable())
tx.policy, tx.node, tx.state = fixture / POLICY, fixture / "node", fixture / "state"
tx.readers = {name: fixture / name for name in (API, CHANNEL)}
before, after = ("absent", "installed_inactive") if action == "install" else ("installed_inactive", "absent")
assert tx.run("inspect") == before
assert tx.run(action) == tx.run("inspect") == tx.run(action) == after
print("VM1_STATIC_PROVISION", action, after)
PY
}

provision install
sudo -n systemd-analyze verify "$unit_file"
sudo -n install -m 0444 -- "$work/archive.tar.gz" "$sealed/archive.tar.gz"

prop() { sudo -n systemctl show --no-pager -p "$1" --value -- "$unit"; }

# The coordinator's own parser must accept what this systemd actually prints.
readback() {
  sudo -n env -i PATH=/usr/bin:/bin LANG=C LC_ALL=C /usr/bin/python3 -I -B -c '
import sys
sys.path.insert(0, sys.argv[1])
from sealed_pid1 import PROPS, UNIT, fixed_systemctl, idle, parse_readback
code, out = fixed_systemctl("show", "--all", "--no-pager", "--property=" + ",".join(PROPS), "--", UNIT)
state = parse_readback(out)
assert code == 0 and (sys.argv[2] != "idle" or idle(state)), state
' "$PWD/tooling" "$1"
}

trial() {
  local digest="$1" expected="$2" before after rc=0
  readback idle
  printf '{"sourceCommit":"%s","artifactSha256":"%s"}\n' "$EXPECTED_HEAD_SHA" "$digest" > "$work/plan.json"
  sudo -n install -m 0444 -- "$work/plan.json" "$sealed/plan.json"
  before="$(prop InvocationID)"
  sudo -n systemctl start -- "$unit" >/dev/null 2>&1 || rc=$?
  after="$(prop InvocationID)"
  printf 'VM1_SEALED_PREPARER_RUN expected=%s start=%s result=%s state=%s exit=%s\n' \
    "$expected" "$rc" "$(prop Result)" "$(prop ActiveState)" "$(prop ExecMainStatus)"
  [[ "$after" =~ ^[0-9a-f]{32}$ && "$after" != "$before" && "$(prop MainPID)" == 0 &&
     "$(prop ExecMainCode)" == 1 && "$(prop ExecMainStatus)" == "$expected" ]]
  readback any
  if [[ "$expected" == 0 ]]; then
    [[ "$rc" == 0 && "$(prop Result)" == success && "$(prop ActiveState)" == active &&
       "$(prop SubState)" == exited ]]
  else
    [[ "$rc" != 0 && "$(prop Result)" == exit-code && "$(prop ActiveState)" == failed ]]
    sudo -n systemctl reset-failed -- "$unit"
  fi
  sudo -n systemctl stop -- "$unit"
  readback idle
}

trial "$good" 0
trial "$(printf '%064d' 0)" 47
trial "$good" 0

sudo -n rm -- "$sealed/archive.tar.gz" "$sealed/plan.json" "$authority/runner-fixture"
provision rollback
sudo -n rm -- "$fixture/node" "$fixture/01-mcp-v3-oracle-runtime-maintenance.rules" \
  "$fixture/mcp-v3-oracle-read-api.service" "$fixture/mcp-v3-update-control-oracle-channel.service" \
  "$fixture/state/maintenance.lock"
sudo -n rmdir -- "$fixture/state" "$fixture" "$authority"
for path in "$worker" "$sealed" "$unit_file"; do
  sudo -n test ! -e "$path"
done
[[ "$(prop LoadState)" == not-found ]]
rm -rf -- "$work"
printf '%s\n' 'VM1_SEALED_PREPARER_PROOF: confinement, exit 0 and 47, readback and cleanup'
