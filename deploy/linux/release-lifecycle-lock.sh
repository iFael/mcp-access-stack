# Shared by the Oracle updater and cutover starter. The caller keeps fd 9
# open until it exits; the detached broker takes the same flock before effects.
acquire_release_lifecycle_lock() {
  local state_root="$1"
  lifecycle_lock="$state_root/release-lifecycle.lock"
  [[ -d "$state_root" && ! -L "$state_root" && ! -L "$lifecycle_lock" ]] ||
    fail 'Unsafe Oracle lifecycle lock path.'
  command -v flock >/dev/null 2>&1 || fail 'Required command is unavailable: flock'
  (umask 077; : >>"$lifecycle_lock")
  exec 9>>"$lifecycle_lock"
  flock -n 9 || fail 'Another Oracle lifecycle operation is active.'
  [[ ! -e "$state_root/release-prune.lock" && ! -L "$state_root/release-prune.lock" ]] ||
    fail 'Release retention or archive requires reconciliation.'
}

assert_not_archived() {
  local state_root="$1" release_id="$2" archive_root="$1/release-candidate-archives"
  [[ ! -L "$archive_root" && ( ! -e "$archive_root" || -d "$archive_root" ) ]] || fail 'Unsafe archive receipt directory.'
  [[ ! -e "$archive_root/$release_id.json" && ! -L "$archive_root/$release_id.json" ]] ||
    fail 'Archived release identity cannot be staged or promoted again.'
}

assert_no_unfinished_cutover() {
  local state_root="$1" release_id="$2" run request_id request_release
  [[ -n "$release_id" ]] || return 0
  for run in "$state_root/linux-cutover-runs"/*; do
    [[ -e "$run" || -L "$run" ]] || continue
    [[ -d "$run" && ! -L "$run" && -f "$run/request.json" && ! -L "$run/request.json" ]] ||
      fail 'An Oracle cutover request requires reconciliation.'
    request_id="${run##*/}"
    request_release="$(jq -er --arg id "$request_id" 'select(.schemaVersion == 1 and .requestId == $id) | .releaseId | strings' "$run/request.json")" ||
      fail 'Invalid Oracle cutover request identity.'
    [[ "$request_release" == "$release_id" ]] || continue
    [[ -f "$run/result.json" && ! -L "$run/result.json" ]] ||
      fail 'An Oracle cutover for this release has no terminal receipt.'
    jq -e --arg id "$request_id" --arg release "$release_id" \
      '.schemaVersion == 1 and .requestId == $id and .releaseId == $release and (.status == "passed" or .status == "failed")' \
      "$run/result.json" >/dev/null || fail 'An Oracle cutover for this release has an invalid terminal receipt.'
  done
}
