#!/bin/bash
set -euo pipefail
# Run only in the independently authorized host-root context, from the
# verified protected enrollment bundle. Never run from the agent checkout.
# prepare generates/exports public enrollment material; activate binds the
# independently verified peer material. No arbitrary commands or destinations.
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
fail() { printf '%s\n' 'remote_host_admin_enrollment_precondition_failed' >&2; exit 1; }
[[ "$EUID" == 0 && "$#" == 1 && ( "$1" == prepare || "$1" == activate || "$1" == runtime-maintenance || "$1" == runtime-maintenance-helper || "$1" == runtime-maintenance-helper-rollback ) ]] || fail
phase="$1"
role="$(hostname)"
[[ "$role" == mcp-access-stack || "$role" == mcp-access-stack-free-2 ]] || fail
root=/opt/mcp-access-stack/remote-host-admin/enrollment
if [[ "$phase" == runtime-maintenance-helper || "$phase" == runtime-maintenance-helper-rollback ]]; then
  root=/opt/mcp-access-stack/remote-host-admin/helper-update
fi
config=/etc/mcp-access-stack/remote-host-admin
account=mcp-v3-host-admin
program=/usr/local/libexec/mcp-v3-remote-host-admin.py
shell=/usr/local/libexec/mcp-v3-remote-host-admin-shell
state=/var/lib/mcp-v3-remote-host-admin
home=/var/lib/mcp-v3-host-admin-home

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
  [[ -f "$1" && "$(stat -c %h -- "$1")" == 1 ]] || fail
  read -r digest _ < <(sha256sum -- "$1")
  [[ "$digest" == "$2" ]] || fail
}
stages=()
trap 'for stage in "${stages[@]}"; do if [[ -d "$stage" ]]; then rm -f -- "$stage/identity" "$stage/identity.pub"; rmdir -- "$stage"; else rm -f -- "$stage"; fi; done' EXIT
publish() {
  local source="$1" pin="$2" target="$3" mode="$4" stage
  check "$source" "$pin"
  trusted "$(dirname "$target")"
  if [[ -e "$target" || -L "$target" ]]; then
    check "$target" "$pin"
    [[ "$(stat -c %a -- "$target")" == "$mode" ]] || fail
    return
  fi
  stage="$(mktemp "$(dirname "$target")/.mcp-host-admin.XXXXXX")"
  stages+=("$stage")
  install -o root -g root -m "$mode" -- "$source" "$stage"
  check "$stage" "$pin"
  if [[ "$target" == /etc/sudoers.d/* ]]; then /usr/sbin/visudo -cf "$stage" >/dev/null; fi
  ln -- "$stage" "$target"
  rm -- "$stage"
  check "$target" "$pin"
}

legacy_program_pin=b25f1637042f9b3ed93ea87ff1c1e6c94bf682f5f5731ed35396c0684916703d
program_pin=302c44ae35791dfa3ed84bbbc39df3c684682763e245ca6598ed0f9bcb9265bf
socket_pin=c537ee9f04842da4f8d9fbda4d49bc9c958416d53f7e47107eb7cab1ec4cafb3
service_pin=7f43c149fac703d4a09e2c309d25d238cf15c40818550e3cb0b16cb4b08c2723
shell_pin=535e93bb4b1c00209f86967e5e1358cb62eed15a239ed9cdc4ec784f03d330b4
sudo_pin=4b90929c2492618a0c5784d357fd7e626f4f67e7dbb17df48f488d7e44994708
check "$root/tooling/remote-host-admin.py" "$program_pin"
trusted /usr/local
if [[ ! -e /usr/local/libexec && ! -L /usr/local/libexec ]]; then
  [[ "$phase" != runtime-maintenance-helper && "$phase" != runtime-maintenance-helper-rollback ]] || fail
  install -d -o root -g root -m 0755 /usr/local/libexec
fi
trusted /usr/local/libexec

if [[ "$phase" == runtime-maintenance || "$phase" == runtime-maintenance-helper || "$phase" == runtime-maintenance-helper-rollback ]]; then
  # A separate root gate installs the bounded operation on an already enrolled primary.
  [[ "$role" == mcp-access-stack && "$(id -gn "$account")" == "$account" ]] || fail
  /usr/bin/systemctl is-active --quiet mcp-v3-remote-host-admin.socket || fail
  trusted "$program"
  [[ "$(stat -c '%a %h' -- "$program")" == '755 1' ]] || fail
  read -r installed _ < <(sha256sum -- "$program")
  [[ "$installed" == "$legacy_program_pin" || "$installed" == "$program_pin" ]] || fail

  helper_source="$root/tooling/oracle-runtime-maintenance.py"
  stager_source="$root/tooling/update-control-oracle-runtime.mjs"
  unit_source="$root/deploy/linux/mcp-v3-oracle-runtime-maintenance@.service"
  policy_source="$root/deploy/linux/01-mcp-v3-oracle-runtime-maintenance.rules"
  legacy_helper_pin=802b3e6ec9a689977d4b7e26fbdb2ce6b8f525a73fc1c33567e386c8818a3798
  previous_helper_pin=e6df40eb2c9ea4b03aafe67e53a46a6592c41b0c851a410bee18d72d859cbf7d
  coordinated_helper_pin=410c0cb3cdcfeaa5e0cde7b072769a48b14ad829142928ec428f6d787de10c71
  enrolled_helper_pin=f827ac4619dd8d5cf54e3f114b49f65678dcda855538edda71b9df98ce938cbe
  previous_observability_pin=cf4f4992391e16309386f0ff01047277b4febaef71bdfabb7737c17f7b1e60a2
  helper_pin=bfc00e47c3116dac1674a8b486dfd1ab47b5d6469a2ee8b769c24e93014197a6
  stager_pin=05ab393f68bd69a8efee0562c00c9bf139e065fe11cec1bdb2ffbf249f36423e
  unit_pin=518d5bca2ee12735716afdb255ca438b4fe01b99584d9874414dae21a82b0595
  policy_pin=d0a82e955581ce6179a6d184b9d9c175d1525d37223ba8b4ae863b230a392f17
  helper=/usr/local/libexec/mcp-v3-oracle-runtime-maintenance.py
  if [[ "$phase" != runtime-maintenance ]]; then
    # Replace only the helper on an intact, independently enrolled primary.
    [[ "$installed" == "$program_pin" ]] || fail
    check /usr/local/libexec/mcp-v3-update-control-oracle-runtime.mjs "$stager_pin"
    check /etc/systemd/system/mcp-v3-oracle-runtime-maintenance@.service "$unit_pin"
    check /etc/polkit-1/rules.d/01-mcp-v3-oracle-runtime-maintenance.rules "$policy_pin"
    [[ "$(stat -c '%a' -- /usr/local/libexec/mcp-v3-update-control-oracle-runtime.mjs /etc/systemd/system/mcp-v3-oracle-runtime-maintenance@.service /etc/polkit-1/rules.d/01-mcp-v3-oracle-runtime-maintenance.rules)" == $'644\n644\n644' ]] || fail
    from="$previous_observability_pin"
    to="$helper_pin"
    if [[ "$phase" == runtime-maintenance-helper-rollback ]]; then
      from="$helper_pin"
      to="$previous_observability_pin"
      helper_source="$root/tooling/oracle-runtime-maintenance.rollback.py"
    fi
    check "$helper_source" "$to"
    trusted "$helper"
    [[ "$(stat -c '%a %h' -- "$helper")" == '755 1' ]] || fail
    read -r installed_helper _ < <(sha256sum -- "$helper")
    if [[ "$installed_helper" != "$to" ]]; then
      [[ "$installed_helper" == "$from" ]] || fail
      stage="$(mktemp "$(dirname "$helper")/.mcp-maintenance-upgrade.XXXXXX")"
      stages+=("$stage")
      install -o root -g root -m 0755 -- "$helper_source" "$stage"
      check "$stage" "$to"
      check "$helper" "$from"
      mv -T -- "$stage" "$helper"
    fi
    check "$helper" "$to"
    printf '%s\n' 'oracle_runtime_maintenance_helper_pinned'
    exit 0
  fi
  check "$helper_source" "$helper_pin"
  check "$stager_source" "$stager_pin"
  check "$unit_source" "$unit_pin"
  check "$policy_source" "$policy_pin"

  if [[ -e "$helper" || -L "$helper" ]]; then
    trusted "$helper"
    [[ "$(stat -c '%a %h' -- "$helper")" == '755 1' ]] || fail
    read -r installed_helper _ < <(sha256sum -- "$helper")
    if [[ "$installed_helper" == "$previous_observability_pin" || "$installed_helper" == "$enrolled_helper_pin" || "$installed_helper" == "$coordinated_helper_pin" || "$installed_helper" == "$previous_helper_pin" || "$installed_helper" == "$legacy_helper_pin" ]]; then
      # A bounded upgrade of known predecessors; never replace an
      # unrecognized host binary or extend the Polkit grant.
      stage="$(mktemp "$(dirname "$helper")/.mcp-maintenance-upgrade.XXXXXX")"
      stages+=("$stage")
      install -o root -g root -m 0755 -- "$helper_source" "$stage"
      check "$stage" "$helper_pin"
      check "$helper" "$installed_helper"
      mv -T -- "$stage" "$helper"
    fi
  fi
  publish "$helper_source" "$helper_pin" "$helper" 755
  publish "$stager_source" "$stager_pin" /usr/local/libexec/mcp-v3-update-control-oracle-runtime.mjs 644
  publish "$unit_source" "$unit_pin" /etc/systemd/system/mcp-v3-oracle-runtime-maintenance@.service 644
  publish "$policy_source" "$policy_pin" /etc/polkit-1/rules.d/01-mcp-v3-oracle-runtime-maintenance.rules 644
  /usr/bin/systemctl daemon-reload

  if [[ "$installed" == "$legacy_program_pin" ]]; then
    stage="$(mktemp "$(dirname "$program")/.mcp-host-admin.XXXXXX")"
    stages+=("$stage")
    install -o root -g root -m 0755 -- "$root/tooling/remote-host-admin.py" "$stage"
    check "$stage" "$program_pin"
    check "$program" "$legacy_program_pin"
    mv -T -- "$stage" "$program"
  fi
  check "$program" "$program_pin"
  printf '%s\n' 'oracle_runtime_maintenance_enrolled'
  exit 0
fi

if [[ "$role" == mcp-access-stack ]]; then
  expected_shell=/usr/sbin/nologin
  expected_home=/nonexistent
  check "$root/deploy/linux/mcp-v3-remote-host-admin.socket" "$socket_pin"
  check "$root/deploy/linux/mcp-v3-remote-host-admin@.service" "$service_pin"
  [[ "$(id -gn mcp-access-stack)" == mcp-access-stack ]] || fail
else
  expected_shell="$shell"
  expected_home="$home"
  check "$root/deploy/linux/mcp-v3-remote-host-admin-shell" "$shell_pin"
  check "$root/deploy/linux/mcp-v3-remote-host-admin.sudoers" "$sudo_pin"
  check /usr/local/libexec/mcp-v3-oracle-admin.py a427cfb01111c8b6584bc2998ad54bec5b0640afd6d413c7c061f1366d2f8376
  publish "$root/deploy/linux/mcp-v3-remote-host-admin-shell" "$shell_pin" "$shell" 755
fi

if ! id "$account" >/dev/null 2>&1; then
  /usr/sbin/useradd --system --user-group --no-create-home --home-dir "$expected_home" --shell "$expected_shell" "$account"
fi
uid="$(id -u "$account")"
gid="$(id -g "$account")"
[[ "$uid" != 0 && "$(id -gn "$account")" == "$account" && "$(id -G "$account")" == "$gid" ]] || fail
[[ "$(getent passwd "$account" | cut -d: -f6)" == "$expected_home" && "$(getent passwd "$account" | cut -d: -f7)" == "$expected_shell" ]] || fail
[[ "$(getent shadow "$account" | cut -d: -f2)" =~ ^[!*] ]] || fail
[[ -z "$(getent passwd | awk -F: -v g="$gid" -v u="$account" '$4==g && $1!=u {print $1}')" ]] || fail
members="$(getent group "$gid" | cut -d: -f4)"
[[ -z "$members" || "$members" == "$account" ]] || fail
if [[ -f "$program" && ! -L "$program" ]]; then
  read -r installed _ < <(sha256sum -- "$program")
  if [[ "$installed" == "$legacy_program_pin" ]]; then
    check "$program" "$legacy_program_pin"
    [[ "$(stat -c %a -- "$program")" == 755 ]] || fail
  else
    publish "$root/tooling/remote-host-admin.py" "$program_pin" "$program" 755
  fi
else
  publish "$root/tooling/remote-host-admin.py" "$program_pin" "$program" 755
fi

trusted /etc
if [[ ! -e /etc/mcp-access-stack && ! -L /etc/mcp-access-stack ]]; then
  install -d -o root -g root -m 0755 /etc/mcp-access-stack
fi
trusted /etc/mcp-access-stack
if [[ ! -e "$config" && ! -L "$config" ]]; then
  install -d -o root -g "$gid" -m 0750 "$config"
fi
trusted "$config"
[[ -d "$config" && "$(stat -c '%u:%g:%a' -- "$config")" == "0:$gid:750" ]] || fail

input_file() {
  trusted "$1"
  [[ -f "$1" && "$(stat -c %h "$1")" == 1 && "$(stat -c %s "$1")" -le 4096 ]] || fail
}
private_address() {
  /usr/bin/python3 -I -B -c 'import importlib.util,sys; s=importlib.util.spec_from_file_location("host_admin","/usr/local/libexec/mcp-v3-remote-host-admin.py"); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.private_address(sys.argv[1])' "$1"
}
read_public_key() {
  input_file "$1"
  mapfile -t lines < "$1"
  [[ "${#lines[@]}" == 1 ]] || fail
  read -r key_type key_data _ <<< "${lines[0]}"
  [[ "$key_type" == ssh-ed25519 && "$key_data" =~ ^[A-Za-z0-9+/=]+$ ]] || fail
  /usr/bin/ssh-keygen -l -f "$1" >/dev/null
}
publish_config() {
  local target="$1" stage
  stage="$(mktemp "$config/.configuration.XXXXXX")"
  stages+=("$stage")
  cat > "$stage"
  [[ "$(stat -c %s "$stage")" -le 4096 ]] || fail
  chown root:"$gid" "$stage"
  chmod 0640 "$stage"
  if [[ -e "$target" || -L "$target" ]]; then
    trusted "$target"
    [[ -f "$target" && "$(stat -c '%u:%g:%a:%h' "$target")" == "0:$gid:640:1" ]] && cmp -s "$stage" "$target" || fail
  else
    ln -- "$stage" "$target"
  fi
  rm -- "$stage"
  trusted "$target"
  [[ "$(stat -c '%u:%g:%a:%h' "$target")" == "0:$gid:640:1" ]] || fail
}

public_receipt() {
  /usr/bin/python3 -I -B -c 'import json,sys; from pathlib import Path; fields=Path(sys.argv[2]).read_text().split(); assert len(fields)>=2 and fields[0]=="ssh-ed25519"; print(json.dumps({"status":"prepared","role":sys.argv[1],"publicKey":" ".join(fields[:2])},separators=(",",":")))' "$role" "$1"
}

if [[ "$role" == mcp-access-stack ]]; then
  [[ "$uid" != "$(id -u mcp-access-stack)" ]] || fail
  if [[ ! -e "$config/identity" && ! -L "$config/identity" && ! -e "$config/identity.pub" && ! -L "$config/identity.pub" ]]; then
    [[ "$phase" == prepare ]] || fail
    stage="$(mktemp -d "$config/.key.XXXXXX")"
    stages+=("$stage")
    /usr/bin/ssh-keygen -q -t ed25519 -N '' -C mcp-v3-host-admin -f "$stage/identity"
    chown root:"$gid" "$stage/identity"
    chmod 0640 "$stage/identity"
    chown root:root "$stage/identity.pub"
    chmod 0644 "$stage/identity.pub"
    ln -- "$stage/identity" "$config/identity"
    ln -- "$stage/identity.pub" "$config/identity.pub"
    rm -- "$stage/identity" "$stage/identity.pub"
    rmdir -- "$stage"
  fi
  trusted "$config/identity"
  trusted "$config/identity.pub"
  [[ "$(stat -c '%u:%g:%a:%h' "$config/identity")" == "0:$gid:640:1" && "$(stat -c '%u:%g:%a:%h' "$config/identity.pub")" == 0:0:644:1 ]] || fail
  [[ "$(/usr/sbin/runuser -u "$account" -- /usr/bin/timeout 5 /usr/bin/ssh-keygen -y -f "$config/identity" </dev/null | awk '{print $1 " " $2}')" == "$(awk 'NR==1 {print $1 " " $2}' "$config/identity.pub")" ]] || fail
  if [[ "$phase" == prepare ]]; then public_receipt "$config/identity.pub"; exit 0; fi

  # Peer address and host public key must be supplied by independent
  # enrollment, never learned from the network on first connection.
  input_file "$root/auxiliary-address"
  address="$(cat "$root/auxiliary-address")"
  private_address "$address"
  read_public_key "$root/auxiliary-host.pub"
  printf '{"address":"%s"}\n' "$address" | publish_config "$config/target.json"
  printf '%s %s %s\n' "$address" "$key_type" "$key_data" | publish_config "$config/known_hosts"
  /usr/bin/python3 -I -B -c 'import importlib.util; s=importlib.util.spec_from_file_location("host_admin","/usr/local/libexec/mcp-v3-remote-host-admin.py"); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.enrolled_target()'
  trusted /etc/systemd/system
  publish "$root/deploy/linux/mcp-v3-remote-host-admin.socket" "$socket_pin" /etc/systemd/system/mcp-v3-remote-host-admin.socket 644
  publish "$root/deploy/linux/mcp-v3-remote-host-admin@.service" "$service_pin" /etc/systemd/system/mcp-v3-remote-host-admin@.service 644
  /usr/bin/systemctl daemon-reload
  for unit in mcp-v3-remote-host-admin.socket mcp-v3-remote-host-admin@enrollment.service; do
    if [[ "$unit" == *.socket ]]; then expected=/etc/systemd/system/$unit
    else expected=/etc/systemd/system/mcp-v3-remote-host-admin@.service; fi
    [[ "$(/usr/bin/systemctl show "$unit" -p FragmentPath --value)" == "$expected" ]] || fail
    [[ -z "$(/usr/bin/systemctl show "$unit" -p DropInPaths --value)" ]] || fail
    [[ "$(/usr/bin/systemctl show "$unit" -p LoadState --value)" == loaded ]] || fail
    [[ "$(/usr/bin/systemctl show "$unit" -p NeedDaemonReload --value)" == no ]] || fail
  done
  /usr/bin/systemctl enable --now mcp-v3-remote-host-admin.socket >/dev/null
  /usr/bin/systemctl is-active --quiet mcp-v3-remote-host-admin.socket
  endpoint=/run/mcp-v3-remote-host-admin.sock
  [[ -S "$endpoint" && ! -L "$endpoint" && "$(stat -c '%u:%g:%a' "$endpoint")" == "0:$(id -g mcp-access-stack):660" ]] || fail
else
  trusted /var/lib
  if [[ ! -e "$home" && ! -L "$home" ]]; then install -d -o root -g root -m 0755 "$home"; fi
  trusted "$home"
  [[ -d "$home" && "$(stat -c '%u:%g:%a' "$home")" == 0:0:755 ]] || fail
  if [[ ! -e "$home/.ssh" && ! -L "$home/.ssh" ]]; then install -d -o root -g root -m 0755 "$home/.ssh"; fi
  trusted "$home/.ssh"
  [[ -d "$home/.ssh" && "$(stat -c '%u:%g:%a' "$home/.ssh")" == 0:0:755 ]] || fail
  if [[ ! -e "$state" && ! -L "$state" ]]; then install -d -o "$uid" -g "$gid" -m 0700 "$state"; fi
  [[ -d "$state" && ! -L "$state" && "$(stat -c '%u:%g:%a' "$state")" == "$uid:$gid:700" ]] || fail
  trusted /etc/ssh/ssh_host_ed25519_key.pub
  if [[ "$phase" == prepare ]]; then public_receipt /etc/ssh/ssh_host_ed25519_key.pub; exit 0; fi

  input_file "$root/primary-address"
  address="$(cat "$root/primary-address")"
  private_address "$address"
  read_public_key "$root/client.pub"

  # Do not rewrite the machine's SSH configuration. Require a safe effective
  # authentication policy for this dedicated identity and source address.
  /usr/sbin/sshd -t
  local_address="$(/usr/sbin/ip -4 route get "$address" | awk 'NR==1 {for(i=1;i<NF;i++) if($i=="src") {print $(i+1); exit}}')"
  private_address "$local_address"
  effective="$(/usr/sbin/sshd -T -C "user=$account,host=$address,addr=$address,laddr=$local_address,lport=22")"
  for setting in 'pubkeyauthentication yes' 'authorizedkeyscommand none' 'trustedusercakeys none' \
    'hostbasedauthentication no' 'gssapiauthentication no' 'kerberosauthentication no' \
    'passwordauthentication no' 'kbdinteractiveauthentication no' 'permituserenvironment no' \
    'forcecommand none' 'usepam yes'; do
    grep -Fxq "$setting" <<< "$effective" || fail
  done
  grep -Eq '^authorizedkeysfile \.ssh/authorized_keys( \.ssh/authorized_keys2)?$' <<< "$effective" || fail
  while read -r _ variable; do
    [[ "$variable" == LANG || "$variable" == 'LC_*' || "$variable" =~ ^LC_[A-Z0-9_]+$ ]] || fail
  done < <(grep '^acceptenv ' <<< "$effective" || true)
  for f in "$home/.ssh/authorized_keys2" "$home/.ssh/environment" "$home/.ssh/rc"; do
    [[ ! -e "$f" && ! -L "$f" ]] || fail
  done
  keyfile="$home/.ssh/authorized_keys"
  stage="$(mktemp "$home/.ssh/.authorized-keys.XXXXXX")"
  stages+=("$stage")
  printf 'from="%s",restrict,command="/usr/bin/python3 -I -B /usr/local/libexec/mcp-v3-remote-host-admin.py endpoint" %s %s\n' "$address" "$key_type" "$key_data" > "$stage"
  chmod 0644 "$stage"
  if [[ -e "$keyfile" || -L "$keyfile" ]]; then
    trusted "$keyfile"
    [[ "$(stat -c '%u:%g:%a:%h' "$keyfile")" == 0:0:644:1 ]] && cmp -s "$stage" "$keyfile" || fail
  fi
  # Inventory enrollment needs no sudo grant. Bind swap to a separately
  # approved operation ID only after any previous transport is reconciled.
  if [[ -e "$root/swap-operation.json" || -L "$root/swap-operation.json" ]]; then
    input_file "$root/swap-operation.json"
    /usr/bin/python3 -I -B -c 'import importlib.util,sys; from pathlib import Path; s=importlib.util.spec_from_file_location("host_admin","/usr/local/libexec/mcp-v3-remote-host-admin.py"); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); r=m.decode(Path(sys.argv[1]).read_bytes()); assert isinstance(r,dict) and set(r)=={"operationId"} and isinstance(r["operationId"],str) and m.UUID.fullmatch(r["operationId"])' "$root/swap-operation.json"
    publish_config "$config/swap-operation.json" < "$root/swap-operation.json"
    /usr/sbin/visudo -cf "$root/deploy/linux/mcp-v3-remote-host-admin.sudoers" >/dev/null
    publish "$root/deploy/linux/mcp-v3-remote-host-admin.sudoers" "$sudo_pin" /etc/sudoers.d/mcp-v3-remote-host-admin 440
    /usr/sbin/visudo -cf /etc/sudoers.d/mcp-v3-remote-host-admin >/dev/null
  else
    # Existing privilege must never silently drift or be dropped.
    [[ ! -e "$config/swap-operation.json" && ! -L "$config/swap-operation.json" &&
       ! -e /etc/sudoers.d/mcp-v3-remote-host-admin && ! -L /etc/sudoers.d/mcp-v3-remote-host-admin ]] || fail
  fi
  if [[ ! -e "$keyfile" && ! -L "$keyfile" ]]; then ln -- "$stage" "$keyfile"; fi
  rm -- "$stage"
  trusted "$keyfile"
  [[ "$(stat -c '%u:%g:%a:%h' "$keyfile")" == 0:0:644:1 ]] || fail
fi
printf '{"status":"installed","capability":"remote_host_admin","role":"%s"}\n' "$role"
