#!/usr/bin/env bash
# Disposable hosted PR runner only, called by the existing PID1 fixture.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${GITHUB_EVENT_NAME:-}" == pull_request && "${RUNNER_OS:-}" == Linux &&
   "${GITHUB_REPOSITORY:-}" == iFael/mcp-access-stack && "${GITHUB_BASE_REF:-}" == main &&
   "${GITHUB_HEAD_REF:-}" == validation/vm1-unprivileged-stage &&
   "${EXPECTED_HEAD_SHA:-}" =~ ^[a-f0-9]{40}$ &&
   "$(git rev-parse HEAD)" == "$EXPECTED_HEAD_SHA" && "$(cat /proc/1/comm)" == systemd ]]
[[ $# == 4 && "$1" == "${RUNNER_TEMP:?}"/mcp-sealed-fixture.* &&
   "$2" =~ ^[a-f0-9]{64}$ && "$4" =~ ^[a-f0-9]{64}$ &&
   "$3" == /* && "$3" == "$(readlink -f -- "$3")" ]]
work="$1"; digest="$2"; node_bin="$3"
unit=mcp-v3-oracle-stage-ci.service
uf="/run/systemd/system/$unit"
tooling="tooling"
lib=/usr/local/libexec/mcp-vm1-stage-ci
state=/run/mcp-vm1-stage-ci
inbox=/var/lib/mcp-vm1-sealed-input
authority=/etc/mcp-vm2-release-authority/runner-fixture
w1=/etc/systemd/system/mcp-vm1-stage-write-witness
w2=/run/systemd/system/mcp-vm1-stage-write-witness
fixture="$work/maintenance-fixture.tar.gz"
check_absent(){ sudo -n test ! -e "$1" && sudo -n test ! -L "$1"; }
prop(){ sudo -n /usr/bin/systemctl show --no-pager -p "$1" --value -- "$unit"; }
sha(){ sha256sum -- "$1" | cut -d ' ' -f1; }
namespace_category() {
  local line rest path errno scope pair found=
  while IFS= read -r line; do
    [[ "$line" == *"Failed to set up mount namespacing: "* ]] || continue
    rest="${line#*Failed to set up mount namespacing: }"
    case "${rest##*: }" in
      "Read-only file system") errno=EROFS ;;
      "No such file or directory") errno=ENOENT ;;
      "Invalid argument") errno=EINVAL ;;
      "Operation not permitted") errno=EPERM ;;
      "Permission denied") errno=EACCES ;;
      "Not a directory") errno=ENOTDIR ;;
      *) errno=unknown ;;
    esac
    scope=undisclosed
    if [[ "$errno" != unknown && "$rest" == /*": "* ]]; then
      path="${rest%: *}"
      path="${path#/run/systemd/unit-root}"
      case "$path" in
        /run/mcp-vm1-sealed-input|/run/mcp-vm1-sealed-input/plan.json|/run/mcp-vm1-sealed-input/archive.tar.gz) scope=runtime-input ;;
        /run/mcp-vm1-stage-ci|/run/private/mcp-vm1-stage-ci|/run/private) scope=runtime-output ;;
        /run) scope=run-overlay ;;
        /tmp|/var/tmp) scope=private-tmp ;;
        /run/systemd|/etc/systemd/system|/etc/mcp-vm2-release-authority|/var/lib/mcp-vm2-release-authority|/usr/local/libexec/mcp-vm2-release-authority|/run/mcp-vm2-release-authority|/var/lib/private|/etc/mcp-access-stack|/opt/mcp-access-stack|/var/lib/mcp-access-stack) scope=protected-path ;;
      esac
    fi
    pair="$scope $errno"
    if [[ -n "$found" && "$found" != "$pair" ]]; then
      found='ambiguous unknown'
    else
      found="$pair"
    fi
  done
  if [[ -n "$found" ]]; then
    printf 'mount %s\n' "$found"
  else
    printf '%s\n' 'unavailable undisclosed unknown'
  fi
}
for x in "$uf" "$uf.d" "$state" "$lib" "$w1" "$w2" "$inbox/plan.json" "$inbox/archive.tar.gz"; do
  check_absent "$x"
done
[[ "$(prop LoadState)" == not-found ]]
sudo -n cmp -s -- "$authority" "$work/witness"
[[ "$(sha "$fixture")" == "$digest" && "$(sha "$node_bin")" == "$4" ]]
sudo -n test -d /run/mcp-vm1-controller-ci.lock
sudo -n mkdir -m 0755 -- "$lib"
parts=(stage-tar.mjs stage-entry.mjs stage-fence.mjs unprivileged-stager.mjs preparer-contract.mjs qualified-runtime-files.mjs qualification-stager.mjs)
sudo -n install -m 0555 -- "$node_bin" "$lib/node"
for item in "${parts[@]}"; do
  sudo -n install -m 0444 -- "$tooling/vm1-stage-ci-$item" "$lib/$item"
  sudo -n cmp -s -- "$tooling/vm1-stage-ci-$item" "$lib/$item"
done
sudo -n install -m 0644 -- "deploy/linux/$unit" "$uf"
sudo -n /usr/bin/systemd-analyze verify "$uf"
sudo -n install -m 0666 -- "$work/witness" "$w1"
sudo -n install -m 0666 -- "$work/witness" "$w2"
sudo -n install -m 0444 -- "$fixture" "$inbox/archive.tar.gz"
sudo -n systemctl daemon-reload
[[ "$(prop FragmentPath)" == "$uf" && -z "$(prop DropInPaths)" && "$(prop DynamicUser)" == yes ]]
printf '{"sourceCommit":"%s","artifactSha256":"%s"}\n' "$EXPECTED_HEAD_SHA" "$digest" > "$work/stage-ci-plan.json"
sudo -n install -m 0444 -- "$work/stage-ci-plan.json" "$inbox/plan.json"
# Capture the time before the single start; never print journal records.
started="$(date +%s)"
if ! sudo -n systemctl start -- "$unit"; then
  outcome="$(prop Result || true)"
  code="$(prop ExecMainCode || true)"
  status="$(prop ExecMainStatus || true)"
  active="$(prop ActiveState || true)"
  case "$outcome" in success|exit-code|signal|timeout|resources|protocol|start-limit-hit) ;; *) outcome=unknown ;; esac
  case "$code" in 0|1|2|3) ;; *) code=unknown ;; esac
  [[ "$status" =~ ^[0-9]{1,3}$ ]] || status=unknown
  case "$active" in inactive|active|failed|activating|deactivating) ;; *) active=unknown ;; esac
  printf 'VM1_STAGE_CI_DIAGNOSTIC result=%s code=%s status=%s active=%s\n' "$outcome" "$code" "$status" "$active"
  if [[ "$status" == 226 ]]; then
    # Only inspect the failed executor, never the full runner journal.
    pid="$(prop ExecMainPID || true)"
    diagnostic='unavailable undisclosed unknown'
    if [[ "$pid" =~ ^[1-9][0-9]{0,9}$ && "$started" =~ ^[0-9]{1,12}$ ]]; then
      if ! diagnostic="$(sudo -n /usr/bin/timeout 5 /usr/bin/journalctl --boot --unit="$unit" \
           --since="@$started" --lines=24 --no-pager --quiet --output=cat \
           "_PID=$pid" "_UID=0" 2>/dev/null | namespace_category)"; then
        diagnostic='unavailable undisclosed unknown'
      fi
    fi
    read -r phase scope reason <<< "$diagnostic"
    printf 'VM1_STAGE_CI_NAMESPACE phase=%s scope=%s reason=%s\n' "$phase" "$scope" "$reason"
  fi
  exit 1
fi
[[ "$(prop ActiveState)" == active && "$(prop SubState)" == exited && "$(prop ExecMainStatus)" == 0 ]]
fingerprint="$(sudo -n /usr/bin/python3 -I -B "$tooling/vm1-stage-ci-verify-stage-fixture.py" "$fixture" "$state" "$EXPECTED_HEAD_SHA" "$digest")"
[[ "$fingerprint" =~ ^[a-f0-9]{64}$ ]]
sudo -n cmp -s -- "$authority" "$work/witness"
sudo -n cmp -s -- "$w1" "$work/witness"
sudo -n cmp -s -- "$w2" "$work/witness"
sudo -n systemctl stop -- "$unit"
check_absent "$state"
sudo -n rm -- "$uf" "$w1" "$w2" "$lib/node" "$inbox/plan.json" "$inbox/archive.tar.gz"
for item in "${parts[@]}"; do sudo -n rm -- "$lib/$item"; done
sudo -n rmdir -- "$lib"
sudo -n systemctl daemon-reload
[[ "$(prop LoadState)" == not-found ]]
rm -- "$work/stage-ci-plan.json"
printf 'VM1_STAGE_CI_VERIFIED_FINGERPRINT %s\n' "$fingerprint"
printf '%s\n' VM1_UNPRIVILEGED_STAGE_FULL_PROOF
