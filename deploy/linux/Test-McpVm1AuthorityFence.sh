#!/usr/bin/env bash
# This harness never runs on the product. It occupies fixed names on a fresh PR runner.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${GITHUB_EVENT_NAME:-}" == pull_request && "${RUNNER_OS:-}" == Linux &&
   "${GITHUB_REPOSITORY:-}" == iFael/mcp-access-stack && "${GITHUB_BASE_REF:-}" == main &&
   "${GITHUB_HEAD_REF:-}" == validation/vm1-unprivileged-stage && "$(id -u)" != 0 ]]
[[ "${EXPECTED_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$EXPECTED_HEAD_SHA" ]]
test "$(cat /proc/1/comm)" = systemd
test -f /sys/fs/cgroup/cgroup.controllers
/usr/bin/python3 -B -E -s tooling/vm1_coordinator_admission_test.py
printf '%s\n' VM1_COORDINATOR_ADMISSION_REPORT_PROOF
/usr/bin/python3 -B -E -s tooling/vm1_legacy_drain_test.py
printf '%s\n' VM1_COORDINATOR_DRAIN_REPORT_PROOF
/usr/bin/python3 -B -E -s tooling/vm1_legacy_inventory_test.py
printf '%s\n' VM1_COORDINATOR_LEGACY_INVENTORY_REPORT_PROOF
/usr/bin/python3 -B -E -s tooling/vm1_admin_inventory_report_test.py
printf '%s\n' VM1_COORDINATOR_ADMIN_REPORT_FIXTURE
node -e 'if (+process.versions.node.split(".")[0] !== 26) process.exit(1)'
node_bin="$(readlink -f "$(command -v node)")"
unit=mcp-v3-oracle-sealed-preparer.service
uf="/run/systemd/system/$unit"
sealed=/var/lib/mcp-vm1-sealed-input
worker=/usr/local/libexec/mcp-vm1-sealed-preparer
authority=/etc/mcp-vm2-release-authority
lock=/run/mcp-vm1-controller-ci.lock
source_unit="deploy/linux/$unit"
source_worker=tooling/preparer-worker.mjs
source_contract=tooling/preparer-contract.mjs
file_sha(){ sha256sum -- "$1" | cut -d ' ' -f1; }
[[ "$(file_sha "$source_unit")" == afa1c27d807465872a36c07d78679b6b3a42fff74f6d54456128e7d48759bacd ]]
[[ "$(file_sha "$source_worker")" == 1f1d2ee86eb6ee0113dbf1894300db9046894fffb1f2fdf1016b2d74ff2e99c1 ]]
[[ "$(file_sha "$source_contract")" == df5a17874c650258c295ab7cbff9e75bb386a9e891b8548607c7275edeba6d0f ]]
sudo -n true
sudo -n mkdir -m 0700 -- "$lock"
lock_id="$(sudo -n stat -c '%d:%i:%u:%g:%a' -- "$lock")"
[[ "$lock_id" =~ ^[0-9]+:[0-9]+:0:0:700$ ]]
for p in "$sealed" "$worker" "$authority" "$uf" "$uf.d"; do
  sudo -n test ! -e "$p"
  sudo -n test ! -L "$p"
done
[[ "$(sudo -n systemctl show -p LoadState --value "$unit")" == not-found ]]
# On ambiguity retain the fixture and lock until the disposable runner terminates.
trap 'printf "%s\n" VM1_SEALED_PREPARER_UNCONFIRMED >&2' ERR
work=$(mktemp -d "${RUNNER_TEMP:?}/mcp-sealed-fixture.XXXXXXXX")
"$node_bin" tooling/vm1-package-fixture-builder.mjs "$work" "$EXPECTED_HEAD_SHA"
tar="$work/vm1-qualification-fixture.tar.gz"
good="$(file_sha "$tar")"
[[ "$good" =~ ^[0-9a-f]{64}$ && "$good" != "$(printf '%064d' 0)" ]]
libexec=/usr/local/libexec
created_libexec=0
sudo -n test ! -L "$libexec"
if ! sudo -n test -e "$libexec"; then
  sudo -n mkdir -m 0755 -- "$libexec"
  created_libexec=1
fi
sudo -n test -d "$libexec"
[[ "$(sudo -n stat -c '%u:%g:%a' -- "$libexec")" == 0:0:755 ]]
sudo -n mkdir -m 0700 -- "$sealed"
sudo -n mkdir -m 0755 -- "$worker" "$authority"
for p in "$sealed" "$worker" "$authority"; do
  sudo -n stat -c '%d:%i:%u:%g:%a' -- "$p"
done > "$work/identity"
printf '%s\n' 'public harmless CI file' > "$work/witness"
sudo -n install -m 0444 -- "$work/witness" "$authority/runner-fixture"
sudo -n install -m 0444 -- "$tar" "$sealed/archive.tar.gz"
sudo -n install -m 0555 -- "$node_bin" "$worker/node"
sudo -n install -m 0444 -- "$source_worker" "$worker/preparer-worker.mjs"
sudo -n install -m 0444 -- "$source_contract" "$worker/preparer-contract.mjs"
sudo -n install -m 0644 -- "$source_unit" "$uf"
sudo -n cmp -s -- "$node_bin" "$worker/node"
sudo -n cmp -s -- "$source_worker" "$worker/preparer-worker.mjs"
sudo -n cmp -s -- "$source_contract" "$worker/preparer-contract.mjs"
sudo -n cmp -s -- "$source_unit" "$uf"
sudo -n /usr/bin/systemd-analyze verify "$uf"
sudo -n systemctl daemon-reload
prop(){ sudo -n /usr/bin/systemctl show --no-pager -p "$1" --value -- "$unit"; }
idle(){
  [[ "$(prop ActiveState)" == inactive && "$(prop MainPID)" == 0 &&
      -z "$(prop DropInPaths)" && "$(prop FragmentPath)" == "$uf" ]]
  local job
  job="$(prop Job)"
  [[ -z "$job" || "$job" == 0 ]]
}
trial(){
  local digest="$1" expected="$2" before after rc=0 result state code status
  idle
  printf '{"sourceCommit":"%s","artifactSha256":"%s"}\n' "$EXPECTED_HEAD_SHA" "$digest" > "$work/plan.json"
  sudo -n install -m 0444 -- "$work/plan.json" "$sealed/plan.json"
  before="$(prop InvocationID)"
  sudo -n /usr/bin/systemctl start -- "$unit" >/dev/null 2>&1 || rc=$?
  after="$(prop InvocationID)"
  result="$(prop Result)"; state="$(prop ActiveState)"; code="$(prop ExecMainCode)"; status="$(prop ExecMainStatus)"
  printf 'VM1_SEALED_PREPARER_RUN expected=%s start=%s result=%s state=%s code=%s exit=%s\n' \
    "$expected" "$rc" "$result" "$state" "$code" "$status"
  [[ "$after" =~ ^[0-9a-f]{32}$ && "$after" != "$(printf '%032d' 0)" && "$after" != "$before" &&
      "$code" == 1 && "$status" == "$expected" && "$(prop MainPID)" == 0 ]]
  if [[ "$expected" == 0 ]]; then
    [[ "$result" == success && "$rc" == 0 && "$state" == active && "$(prop SubState)" == exited ]]
  else
    [[ "$result" == exit-code && "$rc" != 0 && "$state" == failed ]]
    # A proven negative leaves a failed unit; clear only this exact fixture.
    sudo -n /usr/bin/systemctl reset-failed -- "$unit"
  fi
  sudo -n systemctl stop -- "$unit"
  idle
}
trial "$good" 0
trial "$(printf '%064d' 0)" 47
trial "$good" 0
# The previous shell trials are complete; the integration controller owns the
# fixed input files only after the unit is confirmed idle and the inbox emptied.
idle
sudo -n rm -- "$sealed/archive.tar.gz" "$sealed/plan.json"
sudo -n install -m 0444 -- "$tar" "$work/maintenance-fixture.tar.gz"
sudo -n /usr/bin/env -i "PATH=/usr/bin:/bin" "LANG=C" "LC_ALL=C" \
  "GITHUB_ACTIONS=true" "RUNNER_ENVIRONMENT=github-hosted" "RUNNER_OS=Linux" \
  "GITHUB_EVENT_NAME=pull_request" "GITHUB_REPOSITORY=iFael/mcp-access-stack" "GITHUB_BASE_REF=main" \
  "GITHUB_HEAD_REF=$GITHUB_HEAD_REF" "EXPECTED_HEAD_SHA=$EXPECTED_HEAD_SHA" \
  /usr/bin/python3 -B -E -s tooling/disposable-sealed-maintenance.py "$work" "$good" "$(file_sha "$node_bin")" "$node_bin"
idle
sudo -n test ! -e "$sealed/archive.tar.gz"
sudo -n test ! -L "$sealed/archive.tar.gz"
sudo -n test ! -e "$sealed/plan.json"
sudo -n test ! -L "$sealed/plan.json"
sudo -n cmp -s -- "$tar" "$work/maintenance-fixture.tar.gz"
sudo -n cmp -s -- "$work/witness" "$authority/runner-fixture"

for p in "$sealed" "$worker" "$authority"; do
  sudo -n stat -c '%d:%i:%u:%g:%a' -- "$p"
done > "$work/identity-after"
cmp -s -- "$work/identity" "$work/identity-after"
sudo -n cmp -s -- "$source_unit" "$uf"
sudo -n rm -- "$uf" "$worker/node" "$worker/preparer-worker.mjs" "$worker/preparer-contract.mjs" \
  "$work/maintenance-fixture.tar.gz" "$authority/runner-fixture"
sudo -n rmdir -- "$worker" "$sealed" "$authority"
if [[ "$created_libexec" == 1 ]]; then sudo -n rmdir -- "$libexec"; fi
sudo -n systemctl daemon-reload
[[ "$(prop LoadState)" == not-found ]]
[[ "$(sudo -n stat -c '%d:%i:%u:%g:%a' -- "$lock")" == "$lock_id" ]]
sudo -n rmdir -- "$lock"
rm -- "$tar" "$work/witness" "$work/plan.json" "$work/identity" "$work/identity-after"
rmdir -- "$work"
printf 'VM1_SEALED_MAINTENANCE_FULL_PROOF: verifier, locked integration, simulated pause and verified cleanup\n'
