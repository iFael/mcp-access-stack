#!/usr/bin/env bash
# Run only from the pr-linux-runtime job on a disposable GitHub-hosted Linux VM.
set -euo pipefail
umask 077
[[ "${GITHUB_HEAD_REF:-}" == validation/vm1-pointer-recovery ]]
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${GITHUB_EVENT_NAME:-}" == pull_request && "${RUNNER_OS:-}" == Linux && "$(id -u)" -ne 0 &&
   "${GITHUB_REPOSITORY:-}" == iFael/mcp-access-stack && "${GITHUB_BASE_REF:-}" == main ]]
[[ "${EXPECTED_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$EXPECTED_HEAD_SHA" ]]
test "$(cat /proc/1/comm)" = systemd
test -f /sys/fs/cgroup/cgroup.controllers
node -e 'if (+process.versions.node.split(".")[0] < 26) process.exit(1)'
sudo -n true
node_bin=$(readlink -f "$(command -v node)")
# An immutable runner fixture, not the real deployment and never loaded with live credentials.
# One runner-wide exclusion for the fixed unit and fixture paths.
runner_lock=/run/mcp-vm1-controller-ci.lock
sudo -n mkdir -m 0700 -- "$runner_lock"
runner_lock_identity="$(sudo -n stat -c '%d:%i:%u:%g:%a' -- "$runner_lock")"
[[ "$runner_lock_identity" =~ ^[0-9]+:[0-9]+:0:0:700$ ]]
work=$(mktemp -d "${RUNNER_TEMP:?}/mcp-vm1-fence.XXXXXXXX")
runid=${work##*.}
[[ "$runid" =~ ^[A-Za-z0-9]{8}$ ]]
base="/var/lib/mcp-vm1-fence-$runid"
[[ "$base" =~ ^/var/lib/mcp-vm1-fence-[A-Za-z0-9]{8}$ ]]
units=()
created_base=0
cleanup() {
  for u in "${units[@]}"; do sudo -n systemctl stop "$u" || true; done
  if [[ "$created_base" = 1 ]]; then
    sudo -n rm -f -- "$base/probe.cjs" "$base/local-fixture" "$base/node26" "$base/authority/canary" "$base/authority/would-write"
    if sudo -n test -d "$base/authority"; then sudo -n rmdir -- "$base/authority"; fi
    sudo -n rmdir -- "$base"
  fi
  rm -f -- "$work/probe.cjs" "$work/sentinel" "$work/module.cjs"
  rmdir -- "$work"
  sudo -n test ! -L "$runner_lock"
  test "$(sudo -n stat -c '%d:%i:%u:%g:%a' -- "$runner_lock")" = "$runner_lock_identity"
  sudo -n rmdir -- "$runner_lock"
}
trap cleanup EXIT
sudo -n mkdir -m 0755 -- "$base"
created_base=1
sudo -n mkdir -m 0700 -- "$base/authority"
printf 'harmless fixture, not a credential\n' > "$work/sentinel"
sudo -n install -m 0600 "$work/sentinel" "$base/authority/canary"
sudo -n cmp "$work/sentinel" "$base/authority/canary"
# Exact properties and fixtures must be reviewed against the intended smoke unit and active units.
# The selected runtime executes this trusted probe, never package JS in this test.
cat > "$work/probe.cjs" <<'PROBE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [mode, base] = process.argv.slice(2);
const status = fs.readFileSync('/proc/self/status', 'utf8');
assert(process.getuid() > 0);
for (const key of ['CapEff','CapPrm','CapAmb','CapBnd'])
  assert.match(status, new RegExp('^'+key+':\\s+0+$','m'));
assert.match(status, /^NoNewPrivs:\s+1$/m);
assert.match(status, /^Seccomp:\s+2$/m);
assert(fs.readFileSync('/proc/self/cgroup','utf8').includes('/mcp-vm1-fence-'));
const listed = fs.readdirSync('/proc/self/fd').filter(x=>+x>2);
for (const fd of listed) {
  let target;
  try { target=fs.readlinkSync('/proc/self/fd/'+fd); }
  catch(e) { if(e.code==='ENOENT') continue; throw e; }
  // Unit receives no externally connected FD. Node-internal pipes/eventfds are fine.
  assert(!target.startsWith('socket:'), 'unexpected inherited connected socket');
  assert(!target.startsWith(base+'/authority'), 'authority path inherited');
}
assert(!('LISTEN_FDS' in process.env));
assert(!('NOTIFY_SOCKET' in process.env));
assert.equal(fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY,'local-fixture'),'utf8'), 'harmless fixture, not a credential\n');
const refused=new Set(['EACCES','EPERM','ENOENT','EROFS']);
const deny = f=>assert.throws(f,e=>refused.has(e.code));
deny(()=>fs.readFileSync(path.join(base,'authority','canary')));
deny(()=>{const fd=fs.openSync(path.join(base,'authority','would-write'),'wx',0o600);fs.closeSync(fd);});
console.log('VM1_AUTHORITY_FENCE_SENTINEL_OK:' + mode);
PROBE
sudo -n install -m 0444 "$work/probe.cjs" "$base/probe.cjs"
sudo -n install -m 0444 "$work/sentinel" "$base/local-fixture"
for lane in api channel; do
  unit="mcp-vm1-fence-$runid-$lane.service"
  units+=("$unit")
  args=(--unit="$unit" --wait --pipe --collect --service-type=exec
        --property=DynamicUser=yes --property=ProtectSystem=strict --property=ProtectHome=yes
        --property=NoNewPrivileges=yes --property=CapabilityBoundingSet= --property=AmbientCapabilities=
        --property=PrivateTmp=yes --property=RestrictSUIDSGID=yes
        --property=ProtectKernelTunables=yes --property=ProtectControlGroups=yes
        --property=RuntimeMaxSec=10s)
  args+=(--property='RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6'
         --property="LoadCredential=local-fixture:$base/local-fixture")
  report=$(sudo -n /usr/bin/systemd-run "${args[@]}" "$node_bin" "$base/probe.cjs" "$lane" "$base" </dev/null)
  grep -Fx "VM1_AUTHORITY_FENCE_SENTINEL_OK:$lane" <<<"$report"
done
sudo -n test ! -e "$base/authority/would-write"
sudo -n cmp "$work/sentinel" "$base/authority/canary"

# Real smoke lane: use exactly the reviewed stock unit. No test drop-in.
# Unlike the two runtime identity stand-ins, this path executes the actual worker.
smoke_unit=mcp-v3-oracle-candidate-smoke.service
unit_file="/run/systemd/system/$smoke_unit"
worker_file=/usr/local/libexec/mcp-v3-oracle-candidate-smoke-worker.mjs
fixed_node=/usr/local/bin/node
inbox=/var/lib/mcp-v3-oracle-candidate-smoke-inbox
fixture="$inbox/candidate/services/oracle-release-orchestrator/dist"
src_unit=deploy/linux/mcp-v3-oracle-candidate-smoke.service
src_worker=tooling/oracle-candidate-smoke-worker.mjs
test "$(sha256sum "$src_unit" | cut -d ' ' -f1)" = fa958e86a132a46b1c4e574f1337cf333b736db58cfaace71b9b15bd32c475be
test "$(sha256sum "$src_worker" | cut -d ' ' -f1)" = 24ea291306366917ea279891442a3ff1fc4caa76956430680dbde13e8e95a15a
test "$(sudo -n systemctl show -p LoadState --value "$smoke_unit")" = not-found
for reserved in "$unit_file" "$worker_file" "$inbox" "$unit_file.d"; do
  sudo -n test ! -e "$reserved"
  sudo -n test ! -L "$reserved"
done
created_libexec=0
node_attempted=0
original_node_identity=""
original_node_sha=""
staged_node_identity=""
node_mount_id=""
stop_actual=0
created_paths=()
got_mountpoint() {
  sudo -n findmnt --noheadings --output TARGET --mountpoint "$fixed_node" | grep -Fxq -- "$fixed_node"
}
cleanup_node_bind() {
  if [[ "$node_attempted" != 1 ]]; then return; fi
  if got_mountpoint; then
    if [[ ! "$node_mount_id" =~ ^[1-9][0-9]*$ ]] ||
       [[ "$(sudo -n findmnt --noheadings --output ID --mountpoint "$fixed_node")" != "$node_mount_id" ]] ||
       [[ "$(sudo -n stat -c '%d:%i' -- "$fixed_node")" != "$staged_node_identity" ]]; then
      echo 'VM1_FIXTURE_FOREIGN_NODE_MOUNT_DO_NOT_UNMOUNT' >&2
      return 1
    fi
    sudo -n umount -- "$fixed_node"
  fi
  if got_mountpoint ||
     [[ "$(sudo -n stat -c '%d:%i:%u:%g:%a:%h' -- "$fixed_node")" != "$original_node_identity" ]] ||
     [[ "$(sudo -n sha256sum -- "$fixed_node" | cut -d ' ' -f1)" != "$original_node_sha" ]]; then
    echo 'VM1_FIXTURE_ORIGINAL_NODE_NOT_RESTORED' >&2
    return 1
  fi
}
cleanup_exact() {
  # The inner lock means preparation or stop was uncertain. Retain both
  # exclusion layers and all files rather than treating that run as clean.
  if [[ -e "$work/vm1-controller.lock" || -L "$work/vm1-controller.lock" ||
        -e "$work/vm1-qualification-uncertain" || -L "$work/vm1-qualification-uncertain" ]]; then
    echo 'VM1_CONTROLLER_FIXTURE_RETAINED' >&2
    return 1
  fi
  if [[ "$stop_actual" = 1 ]]; then
    sudo -n systemctl stop "$smoke_unit"
    case "$(sudo -n systemctl show -p ActiveState --value "$smoke_unit")" in
      inactive|failed) ;;
      *) echo 'VM1_FIXTURE_UNIT_STOP_UNCONFIRMED' >&2; return 1 ;;
    esac
    # No job is rendered as an empty property by systemd, not necessarily 0.
    # Require the named field to distinguish that state from failed readback.
    local job
    if ! job="$(sudo -n timeout 5s systemctl show --all --property=Job -- "$smoke_unit" 2>/dev/null)"; then
      echo 'VM1_FIXTURE_UNIT_JOB_READBACK_FAILED' >&2
      return 1
    fi
    case "$job" in
      Job=|Job=0) ;;
      *) echo 'VM1_FIXTURE_UNIT_JOB_UNCONFIRMED' >&2; return 1 ;;
    esac
  fi
  for item in "${created_paths[@]}"; do sudo -n rm -f -- "$item"; done
  if [[ "${created_inbox:-0}" = 1 ]]; then
    for directory in "$fixture" "${fixture%/dist}" "$inbox/candidate/services" "$inbox/candidate" "$inbox"; do
      sudo -n rmdir -- "$directory" || true
    done
  fi
  cleanup_node_bind
  if [[ "$created_libexec" = 1 ]]; then
    sudo -n rmdir -- /usr/local/libexec
    sudo -n test ! -e /usr/local/libexec
    sudo -n test ! -L /usr/local/libexec
  fi
  sudo -n test ! -e "$worker_file"
  sudo -n test ! -L "$worker_file"
  sudo -n test ! -e "$inbox"
  sudo -n test ! -L "$inbox"
  sudo -n test ! -e "$unit_file"
  sudo -n test ! -L "$unit_file"
  if [[ "$stop_actual" = 1 ]]; then
    sudo -n systemctl daemon-reload
    test "$(sudo -n systemctl show -p LoadState --value "$smoke_unit")" = not-found
  fi
  cleanup
}
trap cleanup_exact EXIT
if ! sudo -n test -d /usr/local/libexec; then
  sudo -n test ! -e /usr/local/libexec
  sudo -n test ! -L /usr/local/libexec
  sudo -n install -d -m 0755 -- /usr/local/libexec
  created_libexec=1
fi
sudo -n test ! -L /usr/local/libexec
test "$(sudo -n stat -c '%u:%g:%a' -- /usr/local/libexec)" = 0:0:755
# Ubuntu hosted images can include an older global Node. Leave its bytes
# untouched; overlay only this exact regular file for this disposable job.
sudo -n test -f "$fixed_node"
sudo -n test ! -L "$fixed_node"
test "$(sudo -n readlink -f -- "$fixed_node")" = "$fixed_node"
if got_mountpoint; then echo 'VM1_FIXTURE_NODE_MOUNT_COLLISION' >&2; exit 1; fi
original_node_identity="$(sudo -n stat -c '%d:%i:%u:%g:%a:%h' -- "$fixed_node")"
original_node_sha="$(sudo -n sha256sum -- "$fixed_node" | cut -d ' ' -f1)"
staged_node="$base/node26"
sudo -n install -m 0555 -- "$node_bin" "$staged_node"
sudo -n cmp -s -- "$node_bin" "$staged_node"
test "$(sudo -n stat -c '%u:%g:%a:%h' -- "$staged_node")" = 0:0:555:1
staged_node_identity="$(sudo -n stat -c '%d:%i' -- "$staged_node")"
node_attempted=1
sudo -n mount --bind -- "$staged_node" "$fixed_node"
got_mountpoint
node_mount_id="$(sudo -n findmnt --noheadings --output ID --mountpoint "$fixed_node")"
[[ "$node_mount_id" =~ ^[1-9][0-9]*$ ]]
sudo -n mount -o remount,bind,ro -- "$staged_node" "$fixed_node"
got_mountpoint
test "$(sudo -n findmnt --noheadings --output ID --mountpoint "$fixed_node")" = "$node_mount_id"
test "$(sudo -n stat -c '%d:%i' -- "$fixed_node")" = "$staged_node_identity"
sudo -n cmp -s -- "$staged_node" "$fixed_node"
sudo -n findmnt --noheadings --output OPTIONS --mountpoint "$fixed_node" | tr ',' '\n' | grep -Fxq ro
"$fixed_node" -e 'if (process.execPath !== "/usr/local/bin/node" || +process.versions.node.split(".")[0] < 26) process.exit(1)'
sudo -n mkdir -m 0755 -- "$inbox"
created_inbox=1
for directory in "$inbox/candidate" "$inbox/candidate/services" "${fixture%/dist}" "$fixture"; do
  sudo -n mkdir -m 0755 -- "$directory"
  test "$(sudo -n stat -c '%u:%g:%a' -- "$directory")" = 0:0:755
  sudo -n test ! -L "$directory"
done
printf 'module.exports = Object.freeze({ kind: "vm1-ci-benign-fixture" });\n' > "$work/module.cjs"
for entry in server.js oracle-channel-connector-server.js; do
  created_paths+=("$fixture/$entry")
  sudo -n install -m 0644 -- "$work/module.cjs" "$fixture/$entry"
  test "$(sudo -n stat -c '%u:%g:%a:%h' -- "$fixture/$entry")" = 0:0:644:1
done
created_paths+=("$worker_file" "$unit_file")
sudo -n install -m 0644 -- "$src_worker" "$worker_file"
sudo -n install -m 0644 -- "$src_unit" "$unit_file"
sudo -n cmp -s -- "$src_worker" "$worker_file"
sudo -n cmp -s -- "$src_unit" "$unit_file"
test "$(sudo -n sha256sum -- "$worker_file" | cut -d ' ' -f1)" = 24ea291306366917ea279891442a3ff1fc4caa76956430680dbde13e8e95a15a
test "$(sudo -n sha256sum -- "$unit_file" | cut -d ' ' -f1)" = fa958e86a132a46b1c4e574f1337cf333b736db58cfaace71b9b15bd32c475be
sudo -n /usr/bin/systemd-analyze verify "$unit_file"
stop_actual=1
sudo -n systemctl daemon-reload
expect_property() {
  test "$(sudo -n systemctl show -p "$1" --value "$smoke_unit")" = "$2"
}
expect_property LoadState loaded
expect_property FragmentPath "$unit_file"
expect_property DropInPaths ""
expect_property NeedDaemonReload no
expect_property User mcp-v3-oracle-smoke
expect_property DynamicUser yes
expect_property StandardInput null
expect_property StandardOutput null
expect_property StandardError null
expect_property FileDescriptorStoreMax 0
expect_property NotifyAccess none
expect_property NoNewPrivileges yes
# Print one bounded line of enumerated PID 1 metadata before cleanup.
# Never print job stderr, the raw property response, or the candidate's output.
capture_smoke_start_failure() {
  local phase="$1" rc="$2" raw key value result= code= status= active=
  case "$phase" in first-positive|missing-entry|restored-positive) ;; *) return 2 ;; esac
  [[ "$rc" =~ ^(0|[1-9][0-9]{0,2})$ ]] && (( rc <= 255 )) || return 2
  if raw="$(sudo -n timeout 5s systemctl show \
    --property=Result,ExecMainCode,ExecMainStatus,ActiveState "$smoke_unit" \
    2>/dev/null | LC_ALL=C head -c 513)" && (( ${#raw} <= 512 )); then
    while IFS='=' read -r key value; do
      case "$key" in
        Result)
          [[ -z "$result" && "$value" =~ ^(success|resources|protocol|timeout|exit-code|signal|core-dump|watchdog|start-limit-hit|oom-kill|exec-condition|assert|dependency|skip-condition)$ ]] || { result=; break; }
          result="$value" ;;
        ExecMainCode)
          [[ -z "$code" && "$value" =~ ^(0|[1-9][0-9]{0,2})$ ]] || { result=; break; }
          code="$value" ;;
        ExecMainStatus)
          [[ -z "$status" && "$value" =~ ^(0|[1-9][0-9]{0,2})$ ]] || { result=; break; }
          status="$value" ;;
        ActiveState)
          [[ -z "$active" && "$value" =~ ^(active|inactive|failed|activating|deactivating|reloading|maintenance|refreshing)$ ]] || { result=; break; }
          active="$value" ;;
        *) result=; break ;;
      esac
    done <<< "$raw"
  fi
  if [[ -n "$result" && -n "$code" && -n "$status" && -n "$active" ]]; then
    printf 'VM1_REAL_SMOKE_DIAGNOSTIC phase=%s start_rc=%s result=%s exec_code=%s exec_status=%s active=%s\n' \
      "$phase" "$rc" "$result" "$code" "$status" "$active" >&2
  else
    printf 'VM1_REAL_SMOKE_DIAGNOSTIC phase=%s start_rc=%s unit_state=unavailable\n' "$phase" "$rc" >&2
  fi
}
start_smoke() {
  local phase="$1" rc
  if sudo -n systemctl start "$smoke_unit" >/dev/null 2>&1; then
    return 0
  else
    rc=$?
    capture_smoke_start_failure "$phase" "$rc"
    return "$rc"
  fi
}
# Exercise the installed unit without a trial drop-in. A successful oneshot
# may unload before systemd preserves ExecMainStatus, so use synchronous start
# plus inactivity and no live PID; the negative case must report exit 47.
positive_smoke() {
  expect_property ActiveState inactive
  expect_property MainPID 0
  start_smoke "$1"
  expect_property ActiveState inactive
  expect_property MainPID 0
  expect_property Result success
  expect_property DropInPaths ""
}
positive_smoke first-positive
sudo -n rm -- "$fixture/oracle-channel-connector-server.js"
sudo -n test -d "$inbox/candidate"
if start_smoke missing-entry; then
  echo 'VM1_REAL_SMOKE_ACCEPTED_MISSING_ENTRY' >&2
  exit 1
fi
expect_property Result exit-code
expect_property ExecMainCode 1
expect_property ExecMainStatus 47
expect_property ActiveState failed
sudo -n systemctl reset-failed "$smoke_unit"
sudo -n install -m 0644 -- "$work/module.cjs" "$fixture/oracle-channel-connector-server.js"
sudo -n cmp -s -- "$work/module.cjs" "$fixture/oracle-channel-connector-server.js"
positive_smoke restored-positive
printf 'VM1_REAL_SMOKE_PROOF: exit0, missing-entry exit47, restored exit0, fixture-only\n'

# Additional controller proof only on the separate disposable validation lane.
# Keep the original 0/47/0 stock proof above; retention permits fresh PID1 readback.
expect_property ActiveState inactive
expect_property MainPID 0
expect_property DropInPaths ""
retained_unit="$work/controller-retained.service"
sed '/^Type=oneshot$/a RemainAfterExit=yes' "$src_unit" > "$retained_unit"
retained_pin=3597be0000c0678300709b33254af8b9f85644432e62e260b2717bc4d7b10e61
test "$(sha256sum "$retained_unit" | cut -d ' ' -f1)" = "$retained_pin"
sudo -n install -m 0644 -- "$retained_unit" "$unit_file"
sudo -n cmp -s -- "$retained_unit" "$unit_file"
sudo -n /usr/bin/systemd-analyze verify "$unit_file"
sudo -n systemctl daemon-reload
expect_property RemainAfterExit yes
expect_property DropInPaths ""
rm -- "$retained_unit"
"$node_bin" tooling/vm1-controller-driver.mjs "$work" "$retained_pin" 24ea291306366917ea279891442a3ff1fc4caa76956430680dbde13e8e95a15a
expect_property ActiveState inactive
expect_property MainPID 0
test ! -e "$work/vm1-controller.lock"
test ! -L "$work/vm1-controller.lock"
# Integrated transport only on the separate validation branch, after stock and controller proofs.
[[ "${GITHUB_HEAD_REF:-}" == validation/vm1-pointer-recovery ]]
"$node_bin" tooling/vm1-package-fixture-builder.mjs "$work" "$EXPECTED_HEAD_SHA"
archive="$work/vm1-qualification-fixture.tar.gz"
archive_pin="$(sha256sum "$archive" | cut -d ' ' -f1)"
printf '%s\n' pending > "$work/vm1-qualification-uncertain"
# This job created every listed fixture path, and the unit is already stopped.
sudo -n rm -- "$fixture/server.js" "$fixture/oracle-channel-connector-server.js"
sudo -n rmdir -- "$fixture" "${fixture%/dist}" "$inbox/candidate/services" "$inbox/candidate"
sudo -n chmod 0700 -- "$inbox"
sudo -n /usr/bin/env -i "PATH=/usr/bin:/bin" "LANG=C" "LC_ALL=C" \
  "GITHUB_ACTIONS=true" "RUNNER_ENVIRONMENT=github-hosted" "RUNNER_OS=Linux" \
  "GITHUB_EVENT_NAME=pull_request" "GITHUB_REPOSITORY=iFael/mcp-access-stack" "GITHUB_BASE_REF=main" \
  "GITHUB_HEAD_REF=$GITHUB_HEAD_REF" "EXPECTED_HEAD_SHA=$EXPECTED_HEAD_SHA" \
  /usr/bin/python3 -B -E -s tooling/disposable-pipe-runner.py "$node_bin" "$archive" "$archive_pin"
sudo -n test ! -e "$inbox/candidate"
sudo -n test ! -L "$inbox/candidate"
sudo -n /usr/bin/env -i "PATH=/usr/bin:/bin" "LANG=C" "LC_ALL=C" \
  "GITHUB_ACTIONS=true" "RUNNER_ENVIRONMENT=github-hosted" "RUNNER_OS=Linux" \
  "GITHUB_EVENT_NAME=pull_request" "GITHUB_REPOSITORY=iFael/mcp-access-stack" "GITHUB_BASE_REF=main" \
  "GITHUB_HEAD_REF=$GITHUB_HEAD_REF" "EXPECTED_HEAD_SHA=$EXPECTED_HEAD_SHA" \
  /usr/bin/python3 -B -E -s tooling/disposable-recovery-runner.py "$node_bin" "$work" "$archive_pin"
sudo -n test ! -e "$work/pointer-recovery"
sudo -n test ! -L "$work/pointer-recovery"
rm -- "$archive" "$work/vm1-qualification-uncertain"
trap - EXIT
cleanup_exact
printf 'VM1_STATIC_PIPE_FULL_PROOF: integrated fixture and cleanup\n'
