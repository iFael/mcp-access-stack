#!/bin/bash
set -euo pipefail
# One-time independent host-root enrollment. Run only from an independently
# verified administrator-owned release, never via the shared MCP shell.
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
fail() { printf '%s\n' 'credential_qualification_bootstrap_precondition_failed' >&2; exit 1; }
[[ "$EUID" == 0 && "$#" == 0 ]] || fail
root=/opt/mcp-access-stack/credential-qualification/current/deploy/linux
helper=mcp-v3-root-credential-qualification
policy=mcp-v3-credential-qualification.sudoers
helper_sha=04d5b7c6c0ddeb7adfd89a730ba1d39d0af73da070a218fde575f2b87dadff3b
policy_sha=41b5bfd919d727b117b985cb2db78bb28a6856448390ad66372ac8ab00c0fcd4
trusted() {
  local p="$1" uid mode
  while [[ "$p" != / ]]; do
    [[ -e "$p" && ! -L "$p" ]] || fail
    read -r uid mode < <(stat -c '%u %a' -- "$p")
    [[ "$uid" == 0 && "$mode" =~ ^[0-7]{3,4}$ ]] || fail
    (( (8#$mode & 022) == 0 )) || fail
    p="$(dirname -- "$p")"
  done
}
check() {
  trusted "$1"
  [[ -f "$1" ]] || fail
  local digest
  read -r digest _ < <(sha256sum -- "$1")
  [[ "$digest" == "$2" ]] || fail
}
check "$root/$helper" "$helper_sha"
check "$root/$policy" "$policy_sha"
trusted /usr/local
trusted /etc/sudoers.d
if [[ ! -e /usr/local/libexec ]]; then
  install -d -o root -g root -m 0755 /usr/local/libexec
fi
trusted /usr/local/libexec
target_helper=/usr/local/libexec/mcp-v3-root-credential-qualification
target_policy=/etc/sudoers.d/mcp-v3-credential-qualification
# Validate existing files before installing either; never overwrite drift.
if [[ -e "$target_helper" || -L "$target_helper" ]]; then
  check "$target_helper" "$helper_sha"
  [[ "$(stat -c %a "$target_helper")" == 755 ]] || fail
fi
if [[ -e "$target_policy" || -L "$target_policy" ]]; then
  check "$target_policy" "$policy_sha"
  [[ "$(stat -c %a "$target_policy")" == 440 ]] || fail
fi
stage_helper="$(mktemp /usr/local/libexec/.mcp-credential-helper.XXXXXX)"
stage_policy="$(mktemp /etc/sudoers.d/.mcp-credential-policy.XXXXXX)"
trap 'rm -f -- "$stage_helper" "$stage_policy"' EXIT
install -o root -g root -m 0755 -- "$root/$helper" "$stage_helper"
install -o root -g root -m 0440 -- "$root/$policy" "$stage_policy"
check "$stage_helper" "$helper_sha"
check "$stage_policy" "$policy_sha"
/usr/sbin/visudo -cf "$stage_policy" >/dev/null
if [[ ! -e "$target_helper" ]]; then ln -- "$stage_helper" "$target_helper"; fi
if [[ ! -e "$target_policy" ]]; then ln -- "$stage_policy" "$target_policy"; fi
check "$target_helper" "$helper_sha"
check "$target_policy" "$policy_sha"
/usr/sbin/visudo -cf "$target_policy" >/dev/null
printf '{"status":"bootstrap_installed","scope":"credential-qualification"}\n'
