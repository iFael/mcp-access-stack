#!/usr/bin/env bash
set -euo pipefail

npm_log="$(mktemp)"
trap 'rm -f -- "$npm_log"' EXIT

install_dependencies() {
  npm ci --prefer-offline --fetch-timeout=60000 2>&1 | tee "$npm_log"
}

if install_dependencies; then
  exit 0
else
  status=$?
fi

if ! grep -Eq '^npm (error|ERR!) code EIDLETIMEOUT[[:space:]]*$' "$npm_log" ||
   ! grep -Fq 'Idle timeout reached for host `registry.npmjs.org:443`' "$npm_log"; then
  exit "$status"
fi

echo "::warning::The public npm registry stopped responding. Retrying the locked installation once."
sleep 5
install_dependencies
