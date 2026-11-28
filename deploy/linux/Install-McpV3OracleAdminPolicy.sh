#!/bin/bash
set -euo pipefail
# Independent host-root enrollment only, from a separately verified release.
# Never run from the shared agent checkout. No key creation or IAM mutations.
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
fail() { printf '%s\n' 'oracle_admin_enrollment_precondition_failed' >&2; exit 1; }
[[ "$EUID" == 0 && "$#" == 0 ]] || fail
root=/opt/mcp-access-stack/oracle-admin/enrollment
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
# All destinations are fixed and checked before the first file publication.
sources=() hashes=() targets=() modes=()
add() { sources+=("$root/$1"); hashes+=("$2"); targets+=("$3"); modes+=("$4"); }
trusted /usr/local
if [[ ! -e /usr/local/libexec && ! -L /usr/local/libexec ]]; then
  install -d -o root -g root -m 0755 /usr/local/libexec
fi
trusted /usr/local/libexec
role="$(hostname)"
case "$role" in
  mcp-access-stack-free-2)
    id ocarun >/dev/null || fail
    trusted /etc/sudoers.d
    add tooling/oracle-host-admin.py a427cfb01111c8b6584bc2998ad54bec5b0640afd6d413c7c061f1366d2f8376 /usr/local/libexec/mcp-v3-oracle-admin.py 755
    add deploy/linux/mcp-v3-oracle-admin.sudoers b9554b4a544455e7f353fc59f562d0e0a7409d6a77188bccd9b93e926e3246a3 /etc/sudoers.d/mcp-v3-oracle-admin 440
    ;;
  mcp-access-stack)
    account=mcp-v3-oracle-issuer
    uid="$(id -u "$account")"
    gid="$(id -g "$account")"
    [[ "$uid" != 0 && "$uid" != "$(id -u mcp-access-stack)" && "$(id -G "$account")" == "$gid" ]] || fail
    [[ "$(id -gn "$account")" == "$account" && "$(id -gn mcp-access-stack)" == mcp-access-stack ]] || fail
    [[ "$(getent passwd "$account" | cut -d: -f7)" == /usr/sbin/nologin ]] || fail
    [[ -z "$(getent passwd | awk -F: -v g="$gid" -v u="$account" '$4==g && $1!=u {print $1}')" ]] || fail
    members="$(getent group "$gid" | cut -d: -f4)"
    [[ -z "$members" || "$members" == "$account" ]] || fail
    config=/etc/mcp-access-stack/oracle-admin
    trusted "$config"
    for name in targets.json oci-config oci-key.pem; do
      p="$config/$name"
      trusted "$p"
      [[ -f "$p" && "$(stat -c '%u:%g:%a:%h' "$p")" == "0:$gid:640:1" ]] || fail
    done
    venv=/opt/mcp-access-stack/oracle-admin/venv
    trusted "$venv"
    [[ -d "$venv" && -x "$venv/bin/python3" ]] || fail
    bad="$(find "$venv" \( ! -uid 0 -o \( ! -type l -a -perm /022 \) -o \( ! -type l -a ! -type d -a ! -type f \) \) -print -quit)"
    [[ -z "$bad" ]] || fail
    while IFS= read -r -d '' link; do
      resolved="$(readlink -f -- "$link")"
      [[ "$resolved" == "$venv/"* || "$resolved" =~ ^/usr/bin/python3\.[0-9]+$ ]] || fail
      trusted "$resolved"
    done < <(find "$venv" -type l -print0)
    state=/var/lib/mcp-v3-oracle-admin-issuer
    trusted /var/lib
    if [[ ! -e "$state" && ! -L "$state" ]]; then
      install -d -o "$uid" -g "$gid" -m 0700 "$state"
    fi
    [[ -d "$state" && ! -L "$state" && "$(stat -c '%u:%g:%a' "$state")" == "$uid:$gid:700" ]] || fail
    # The primary agent must retain NoNewPrivileges. No sudo permission is installed.
    [[ ! -e /etc/sudoers.d/mcp-v3-oracle-admin-issuer && ! -L /etc/sudoers.d/mcp-v3-oracle-admin-issuer ]] || fail
    trusted /etc/systemd/system
    add tooling/oracle-admin-issuer.py 9ec61957a28149a8109a07403508c4b1a3a01e1ca6d39b2e8f5e8539de0319e3 /usr/local/libexec/mcp-v3-oracle-admin-issuer 755
    add deploy/linux/mcp-v3-oracle-admin-issuer.socket 45d6b4b25a90b5da561c94c662ec99e97491992f507a4d99710fd9e420c7fa6a /etc/systemd/system/mcp-v3-oracle-admin-issuer.socket 644
    add deploy/linux/mcp-v3-oracle-admin-issuer@.service 713624b560e48266055ca797220dffd99b70c8b3b49e14c29111f3ae0461fe3a /etc/systemd/system/mcp-v3-oracle-admin-issuer@.service 644
    ;;
  *) fail ;;
esac
for i in "${!targets[@]}"; do
  check "${sources[i]}" "${hashes[i]}"
  target="${targets[i]}"
  trusted "$(dirname "$target")"
  if [[ -e "$target" || -L "$target" ]]; then
    check "$target" "${hashes[i]}"
    [[ "$(stat -c %a "$target")" == "${modes[i]}" ]] || fail
  fi
done
stages=()
trap 'for stage in "${stages[@]}"; do rm -f -- "$stage"; done' EXIT
for i in "${!targets[@]}"; do
  target="${targets[i]}"
  stage="$(mktemp "$(dirname "$target")/.mcp-oracle-admin.XXXXXX")"
  stages+=("$stage")
  install -o root -g root -m "${modes[i]}" -- "${sources[i]}" "$stage"
  check "$stage" "${hashes[i]}"
  if [[ "$target" == /etc/sudoers.d/* ]]; then /usr/sbin/visudo -cf "$stage" >/dev/null; fi
done
for i in "${!targets[@]}"; do
  target="${targets[i]}"
  if [[ ! -e "$target" ]]; then ln -- "${stages[i]}" "$target"; fi
  check "$target" "${hashes[i]}"
  [[ "$(stat -c %a "$target")" == "${modes[i]}" ]] || fail
done
if [[ "$role" == mcp-access-stack ]]; then
  /usr/bin/systemctl daemon-reload
  for unit in mcp-v3-oracle-admin-issuer.socket mcp-v3-oracle-admin-issuer@enrollment.service; do
    if [[ "$unit" == *.socket ]]; then expected=/etc/systemd/system/$unit
    else expected=/etc/systemd/system/mcp-v3-oracle-admin-issuer@.service; fi
    [[ "$(/usr/bin/systemctl show "$unit" -p FragmentPath --value)" == "$expected" ]] || fail
    [[ -z "$(/usr/bin/systemctl show "$unit" -p DropInPaths --value)" ]] || fail
    [[ "$(/usr/bin/systemctl show "$unit" -p LoadState --value)" == loaded ]] || fail
    [[ "$(/usr/bin/systemctl show "$unit" -p NeedDaemonReload --value)" == no ]] || fail
  done
  /usr/bin/systemctl enable --now mcp-v3-oracle-admin-issuer.socket >/dev/null
  /usr/bin/systemctl is-active --quiet mcp-v3-oracle-admin-issuer.socket
  endpoint=/run/mcp-v3-oracle-admin-issuer.sock
  [[ -S "$endpoint" && ! -L "$endpoint" && "$(stat -c '%u:%g:%a' "$endpoint")" == "0:$(id -g mcp-access-stack):660" ]] || fail
else
  /usr/sbin/visudo -cf /etc/sudoers.d/mcp-v3-oracle-admin >/dev/null
fi
printf '{"status":"installed","capability":"oracle_admin"}\n'
