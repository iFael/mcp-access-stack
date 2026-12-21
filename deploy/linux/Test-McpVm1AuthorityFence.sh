#!/usr/bin/env bash
# Run only from the pr-linux-runtime job on a disposable GitHub-hosted Linux VM.
set -euo pipefail
umask 077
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
  rm -f -- "$work/probe.cjs" "$work/sentinel" "$work/module.cjs" "$work/manager-environment.fixture.json" "$work/trial-env.conf"
  rmdir -- "$work"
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
test "$(sha256sum "$src_unit" | cut -d ' ' -f1)" = 4e80470db0d6e12af976af24e14c1697a41424effc51da15c05357a948f49114
test "$(sha256sum "$src_worker" | cut -d ' ' -f1)" = 24ea291306366917ea279891442a3ff1fc4caa76956430680dbde13e8e95a15a
test "$(sudo -n systemctl show -p LoadState --value "$smoke_unit")" = not-found
trial_directory="$unit_file.d"
trial_file="$trial_directory/90-runner-environment-trial.conf"
trial_created=0
for reserved in "$unit_file" "$worker_file" "$inbox" "$trial_directory"; do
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
  if [[ "$stop_actual" = 1 ]]; then
    sudo -n systemctl stop "$smoke_unit"
    case "$(sudo -n systemctl show -p ActiveState --value "$smoke_unit")" in
      inactive|failed) ;;
      *) echo 'VM1_FIXTURE_UNIT_STOP_UNCONFIRMED' >&2; return 1 ;;
    esac
    test "$(sudo -n systemctl show -p Job --value "$smoke_unit")" = 0
  fi
  for item in "${created_paths[@]}"; do sudo -n rm -f -- "$item"; done
  if [[ "$trial_created" == 1 ]]; then sudo -n rmdir -- "$trial_directory"; fi
  if [[ "${created_inbox:-0}" = 1 ]]; then
    for directory in "$fixture" "${fixture%/dist}" "$inbox/candidate/services" "$inbox/candidate" "$inbox"; do
      sudo -n rmdir -- "$directory" || true
    done
  fi
  cleanup_node_bind
  if [[ "$created_libexec" = 1 ]]; then sudo -n rmdir -- /usr/local/libexec || true; fi
  if [[ "$stop_actual" = 1 ]]; then sudo -n systemctl daemon-reload || true; fi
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
test "$(sudo -n sha256sum -- "$unit_file" | cut -d ' ' -f1)" = 4e80470db0d6e12af976af24e14c1697a41424effc51da15c05357a948f49114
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
  case "$phase" in first-positive|trial-positive|restored-stock|missing-entry|restored-positive) ;; *) return 2 ;; esac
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
# Keep the manager's raw response in a private pipe. Only keyed name digests
# go in the read-only runner fixture; neither values nor variable names are logged.
manager_fixture="$inbox/candidate/manager-environment.fixture.json"
if sudo -n timeout 5s systemctl show-environment 2>/dev/null |
  "$node_bin" --input-type=module -e '
    import { writeFileSync } from "node:fs";
    import { makeManagerNameSample, makeTrialEnvironmentDropIn } from "./tooling/oracle-candidate-smoke-worker.mjs";
    let source = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      source += chunk;
      if (Buffer.byteLength(source) > 128 * 1024) process.exit(1);
    }
    try {
      const sample = makeManagerNameSample(source);
      const trial = makeTrialEnvironmentDropIn(source);
      // Retain the runner-only oneshot exit properties until the harness
      // reads them and explicitly stops the service. No process is kept alive.
      if (trial) writeFileSync(process.argv[1], trial + "RemainAfterExit=yes\n", { flag: "wx", mode: 0o600 });
      process.stdout.write(sample);
    }
    catch { process.exitCode = 1; }
  ' "$work/trial-env.conf" > "$work/manager-environment.fixture.json" 2>/dev/null; then
  created_paths+=("$manager_fixture")
  sudo -n install -m 0444 -- "$work/manager-environment.fixture.json" "$manager_fixture"
  test "$(sudo -n stat -c '%u:%g:%a:%h' -- "$manager_fixture")" = 0:0:444:1
  sudo -n cmp -s -- "$work/manager-environment.fixture.json" "$manager_fixture"
else
  echo 'VM1_MANAGER_ENV_SAMPLE_UNAVAILABLE' >&2
fi
# Report the first setup failure without logging systemd property values,
# the trial rule, or command output from a failed operation.
trial_step() {
  local stage="$1"
  shift
  case "$stage" in
    sample|mkdir|install|compare|reload|fragment|drop-in|result|exec-code|exec-status|inactive|failed|retained|substate|main-pid|stop|restored-drop-in|stock-result|stock-exec-code|stock-exec-status) ;;
    *) return 2 ;;
  esac
  if ! "$@" >/dev/null 2>&1; then
    printf 'VM1_MANAGER_ENV_TRIAL_SETUP_FAILED stage=%s\n' "$stage" >&2
    return 1
  fi
}
trial_used=0
if [[ -s "$work/trial-env.conf" ]]; then
  # Run B before A so a stock refusal cannot end the experiment early.
  # B only subtracts names from the same manager snapshot used for readback.
  printf 'VM1_MANAGER_ENV_TRIAL_BEGIN lane=isolated-runner\n'
  trial_step sample test -s "$work/trial-env.conf"
  trial_step mkdir sudo -n mkdir -m 0755 -- "$trial_directory"
  trial_created=1
  created_paths+=("$trial_file")
  trial_step install sudo -n install -m 0644 -- "$work/trial-env.conf" "$trial_file"
  trial_step compare sudo -n cmp -s -- "$trial_file" "$work/trial-env.conf"
  trial_step reload sudo -n systemctl daemon-reload
  trial_step fragment expect_property FragmentPath "$unit_file"
  trial_step drop-in expect_property DropInPaths "$trial_file"
  trial_used=1
  printf 'VM1_MANAGER_ENV_TRIAL_SETUP_OK\n'
  start_smoke trial-positive
  printf 'VM1_MANAGER_ENV_TRIAL_START_OK\n'
else
  start_smoke first-positive
fi
trial_step result expect_property Result success
trial_step exec-code expect_property ExecMainCode 1
trial_step exec-status expect_property ExecMainStatus 0
if [[ "$trial_used" == 1 ]]; then
  trial_step retained expect_property ActiveState active
  trial_step substate expect_property SubState exited
  trial_step main-pid expect_property MainPID 0
  trial_step stop sudo -n systemctl stop "$smoke_unit"
fi
trial_step inactive expect_property ActiveState inactive
# Check only the disposable fixture: missing second entry must fail via worker,
# not AssertPath, timeout or process-launch failure.
sudo -n rm -- "$fixture/oracle-channel-connector-server.js"
sudo -n test -d "$inbox/candidate"
if start_smoke missing-entry; then
  echo 'VM1_REAL_SMOKE_ACCEPTED_MISSING_ENTRY' >&2
  exit 1
fi
trial_step result expect_property Result exit-code
trial_step exec-code expect_property ExecMainCode 1
trial_step exec-status expect_property ExecMainStatus 47
trial_step failed expect_property ActiveState failed
sudo -n systemctl reset-failed "$smoke_unit"
sudo -n install -m 0644 -- "$work/module.cjs" "$fixture/oracle-channel-connector-server.js"
sudo -n cmp -s -- "$work/module.cjs" "$fixture/oracle-channel-connector-server.js"
start_smoke restored-positive
trial_step result expect_property Result success
trial_step exec-code expect_property ExecMainCode 1
trial_step exec-status expect_property ExecMainStatus 0
if [[ "$trial_used" == 1 ]]; then
  trial_step retained expect_property ActiveState active
  trial_step substate expect_property SubState exited
  trial_step main-pid expect_property MainPID 0
  trial_step stop sudo -n systemctl stop "$smoke_unit"
fi
trial_step inactive expect_property ActiveState inactive
if [[ "$trial_used" == 1 ]]; then
  sudo -n rm -- "$trial_file"
  sudo -n rmdir -- "$trial_directory"
  trial_created=0
  sudo -n systemctl daemon-reload
  trial_step restored-drop-in expect_property DropInPaths ""
  printf 'VM1_MANAGER_ENV_TRIAL_0_47_0_OK\n'
  if start_smoke restored-stock; then
    echo 'VM1_MANAGER_ENV_TRIAL_DID_NOT_REPRODUCE' >&2
    exit 1
  fi
  expect_property Result exit-code
  expect_property ExecMainCode 1
  expect_property ExecMainStatus 72
  printf 'VM1_MANAGER_ENV_TRIAL_PROOF: stock exit72, trial 0/47/0, restored stock exit72; runner only\n'
  # The experiment does not satisfy the stock-unit gate.
  exit 1
fi
printf 'VM1_REAL_SMOKE_PROOF: exit0, missing-entry exit47, restored exit0, fixture-only\n'
