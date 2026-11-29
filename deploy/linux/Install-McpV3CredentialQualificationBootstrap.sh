#!/bin/bash
set -euo pipefail
# Independent host-root enrollment from the verified protected release.
# The shared MCP agent keeps NoNewPrivileges; no sudo policy is installed.
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
fail() { printf '%s\n' 'credential_qualification_bootstrap_precondition_failed' >&2; exit 1; }
[[ "$EUID" == 0 && "$#" == 0 && "$(hostname)" == mcp-access-stack ]] || fail
root=/opt/mcp-access-stack/credential-qualification/current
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
  local digest
  trusted "$1"
  [[ -f "$1" ]] || fail
  read -r digest _ < <(sha256sum -- "$1")
  [[ "$digest" == "$2" ]] || fail
}
# No parallel legacy privilege path. Any existing policy needs independent
# administrator reconciliation, not deletion by the enrollment script.
[[ ! -e /etc/sudoers.d/mcp-v3-credential-qualification && ! -L /etc/sudoers.d/mcp-v3-credential-qualification ]] || fail
[[ "$(id -gn mcp-access-stack)" == mcp-access-stack ]] || fail
trusted "$root"
config=/etc/mcp-access-stack/credentials
trusted "$config"
# Installing the fixed provisioning socket does not enroll secrets or
# start the qualification service. The root helper separately requires
# the protected configuration and immutable runtime before install/start.
[[ -d "$config" ]] || fail
check "$root/services/mcp-gateway/dist/credentials/qualification-service-cli.js" 0df47cd36d156afc400089204ed701c99a86a8aad04e71fd0d494d97b205a5c3
sources=(
  "$root/deploy/linux/mcp-v3-root-credential-qualification"
  "$root/tooling/credential-service-dispatcher.py"
  "$root/deploy/linux/mcp-v3-credential-provision.socket"
  "$root/deploy/linux/mcp-v3-credential-provision@.service"
)
hashes=(
  04d5b7c6c0ddeb7adfd89a730ba1d39d0af73da070a218fde575f2b87dadff3b
  d683f9d332e22044e81ce6154d34cbba4407b71d0df4634d72ec5be98caa4e4f
  ed96f51fa8d4d437778d36bee7973ab9c566d91c78876e0c0f2a44148e6d9f6e
  8a62933cfff1c56ae6ba48ab79dc4b2e58dddacd7a4323c66e746695fb37151a
)
targets=(
  /usr/local/libexec/mcp-v3-root-credential-qualification
  /usr/local/libexec/mcp-v3-credential-service-dispatcher.py
  /etc/systemd/system/mcp-v3-credential-provision.socket
  /etc/systemd/system/mcp-v3-credential-provision@.service
)
modes=(755 755 644 644)
for i in "${!sources[@]}"; do check "${sources[i]}" "${hashes[i]}"; done
trusted /usr/local
trusted /etc/systemd/system
if [[ ! -e /usr/local/libexec && ! -L /usr/local/libexec ]]; then
  install -d -o root -g root -m 0755 /usr/local/libexec
fi
trusted /usr/local/libexec
for i in "${!targets[@]}"; do
  target="${targets[i]}"
  if [[ -e "$target" || -L "$target" ]]; then
    check "$target" "${hashes[i]}"
    [[ "$(stat -c %a -- "$target")" == "${modes[i]}" ]] || fail
  fi
done
stages=()
trap 'for stage in "${stages[@]}"; do rm -f -- "$stage"; done' EXIT
for i in "${!targets[@]}"; do
  stage="$(mktemp "$(dirname "${targets[i]}")/.mcp-credential-provision.XXXXXX")"
  stages+=("$stage")
  install -o root -g root -m "${modes[i]}" -- "${sources[i]}" "$stage"
  check "$stage" "${hashes[i]}"
done
for i in "${!targets[@]}"; do
  target="${targets[i]}"
  if [[ ! -e "$target" ]]; then ln -- "${stages[i]}" "$target"; fi
  check "$target" "${hashes[i]}"
  [[ "$(stat -c %a -- "$target")" == "${modes[i]}" ]] || fail
done
/usr/bin/systemctl daemon-reload
for unit in mcp-v3-credential-provision.socket mcp-v3-credential-provision@enrollment.service; do
  if [[ "$unit" == *.socket ]]; then expected=/etc/systemd/system/$unit
  else expected=/etc/systemd/system/mcp-v3-credential-provision@.service; fi
  [[ "$(/usr/bin/systemctl show "$unit" -p FragmentPath --value)" == "$expected" ]] || fail
  [[ -z "$(/usr/bin/systemctl show "$unit" -p DropInPaths --value)" ]] || fail
  [[ "$(/usr/bin/systemctl show "$unit" -p LoadState --value)" == loaded ]] || fail
  [[ "$(/usr/bin/systemctl show "$unit" -p NeedDaemonReload --value)" == no ]] || fail
done
/usr/bin/systemctl enable --now mcp-v3-credential-provision.socket >/dev/null
/usr/bin/systemctl is-active --quiet mcp-v3-credential-provision.socket
endpoint=/run/mcp-v3-credential-provision.sock
[[ -S "$endpoint" && ! -L "$endpoint" && "$(stat -c '%u:%g:%a' "$endpoint")" == "0:$(id -g mcp-access-stack):660" ]] || fail
printf '{"status":"bootstrap_installed","scope":"credential-qualification"}\n'
