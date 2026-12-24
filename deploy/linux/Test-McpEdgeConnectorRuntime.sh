#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
launcher="$root/deploy/linux/Start-McpEdgeConnector.sh"
unit="$root/deploy/linux/mcp-access-stack-edge-connector.service"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

project="$tmp/project"
release="$tmp/release"
runtime="$tmp/runtime"
secrets="$tmp/secrets"
mkdir -p "$project" "$release/services/mcp-gateway/dist" "$release/services/browser-worker/dist" "$release/runtime/native-libs/usr/lib/x86_64-linux-gnu" "$release/runtime/native-libs/usr/share/fonts/truetype/dejavu" "$runtime" "$secrets"
printf 'fixture\t0\tamd64\tfixture\n' > "$release/runtime/native-libs/packages.v1.tsv"
printf 'font-fixture\n' > "$release/runtime/native-libs/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
printf '// fixture\n' > "$release/services/mcp-gateway/dist/edge-connector-cli.js"
printf '// browser fixture\n' > "$release/services/browser-worker/dist/server.js"
printf '{}\n' > "$tmp/policy.json"
printf '%s' 'cccccccccccccccccccccccccccccccc' > "$secrets/connector-token"

fake_node="$tmp/node"
cat > "$fake_node" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "-p" && "${2:-}" == "process.versions.node" ]]; then
  printf '26.0.0\n'
  exit 0
fi
if [[ "${1:-}" == *.js ]]; then
  printf 'connector-executed\n'
  exit 0
fi
printf 'unexpected fake node invocation: %s\n' "${1:-}" >&2
exit 99
EOF
chmod +x "$fake_node"
chmod 600 "$secrets/connector-token"

export VS_CODE_GPT_STACK_ROOT="$project"
export MCP_RELEASE_ROOT="$release"
export MCP_ACCESS_STACK_RUNTIME_ROOT="$runtime"
export MCP_EDGE_BASE_URL='https://mcp-access-stack.example.workers.dev'
export MCP_CONNECTOR_TOKEN_FILE="$secrets/connector-token"
export VS_CODE_GPT_POLICY_PATH="$tmp/policy.json"
export MCP_NODE_BINARY="$fake_node"
export MCP_CONNECTOR_MAX_CONCURRENT_REQUESTS=8

output="$(bash "$launcher" --from-environment --validate-only)"
grep -Fq 'status=validated' <<<"$output"
grep -Fq "releaseRoot=$release" <<<"$output"
grep -Fq 'nodeVersion=26.0.0' <<<"$output"
grep -Fq 'browserRuntimeReady=true' <<<"$output"
grep -Fq "browserWorkerPath=$release/services/browser-worker/dist/server.js" <<<"$output"
grep -Fq 'playwrightBrowsersPath=0' <<<"$output"
grep -Fq "browserNativeLibPath=$release/runtime/native-libs/usr/lib/x86_64-linux-gnu" <<<"$output"
grep -Fq "browserNativeFontPath=$release/runtime/native-libs/usr/share/fonts" <<<"$output"
grep -Fq "fontconfigFile=$runtime/browser-fontconfig/fonts.conf" <<<"$output"

legacy_release="$tmp/legacy-release"
mkdir -p "$legacy_release/services/mcp-gateway/dist"
printf '// legacy connector fixture\n' > "$legacy_release/services/mcp-gateway/dist/edge-connector-cli.js"
export MCP_RELEASE_ROOT="$legacy_release"
legacy_output="$(bash "$launcher" --from-environment --validate-only)"
grep -Fq 'status=validated' <<<"$legacy_output"
grep -Fq 'browserRuntimeReady=false' <<<"$legacy_output"
grep -Fq 'browserRuntimeReason=Built Browser Worker was not found:' <<<"$legacy_output"
grep -Fq 'connector-executed' <<<"$(bash "$launcher" --from-environment)"
export MCP_RELEASE_ROOT="$release"


export MCP_EDGE_BASE_URL='http://example.invalid'
if bash "$launcher" --from-environment --validate-only >/dev/null 2>&1; then
  echo 'expected non-HTTPS Edge origin to be rejected' >&2
  exit 1
fi
export MCP_EDGE_BASE_URL='https://mcp-access-stack.example.workers.dev'

bash -n "$launcher"
bash -n "$root/deploy/linux/Install-McpAccessStack.sh"
bash -n "$root/deploy/linux/Update-McpAccessStack.sh"
bash -n "$root/deploy/linux/Start-McpAccessStackCutover.sh"
bash -n "$root/deploy/linux/Prepare-McpBrowserRuntime.sh"
grep -Fq 'libatk1.0-0t64' "$root/deploy/linux/Prepare-McpBrowserRuntime.sh"
grep -Fq 'libxrender1' "$root/deploy/linux/Prepare-McpBrowserRuntime.sh"
grep -Fq 'libxi6' "$root/deploy/linux/Prepare-McpBrowserRuntime.sh"
grep -Fq 'fonts-dejavu-core' "$root/deploy/linux/Prepare-McpBrowserRuntime.sh"
grep -Fq 'LD_LIBRARY_PATH' "$root/deploy/linux/Start-McpEdgeConnector.sh"
grep -Fq 'FONTCONFIG_FILE' "$root/deploy/linux/Start-McpEdgeConnector.sh"
grep -Fq 'chromium_headless_shell-' "$root/deploy/linux/Install-McpAccessStack.sh"
grep -Fq 'ffmpeg-' "$root/deploy/linux/Install-McpAccessStack.sh"
grep -Fq 'Prepare-McpBrowserRuntime.sh' "$root/deploy/linux/Update-McpAccessStack.sh"
grep -Fq 'npx playwright install chromium' "$root/deploy/linux/Prepare-McpBrowserRuntime.sh"
grep -Fq 'chromium_headless_shell-' "$root/deploy/linux/Update-McpAccessStack.sh"
grep -Fq 'ffmpeg-' "$root/deploy/linux/Update-McpAccessStack.sh"
if command -v pwsh >/dev/null 2>&1; then
  pwsh -NoLogo -NoProfile -NonInteractive -Command '& { $tokens=$null; $errors=$null; [Management.Automation.Language.Parser]::ParseFile($args[0],[ref]$tokens,[ref]$errors) | Out-Null; if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 } }' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
fi
grep -Fq 'Invoke-McpAccessStackCutoverBroker.ps1' "$root/deploy/linux/Start-McpAccessStackCutover.sh"
grep -Fq 'systemd-run --user' "$root/deploy/linux/Start-McpAccessStackCutover.sh"
grep -Fq "MCP_CONNECTOR_HANDOVER='1'" "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'Wait-Selected $edgeBaseUrl $activeRevision @($previousId) 120 -ConnectorProcess $handover' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'Wait-Candidate $edgeBaseUrl $activeRevision $candidateRevision $previousId 120 -ConnectorProcess $handover' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
if grep -Fq 'MCP_CONNECTOR_HANDOVER' "$unit"; then
  echo 'persistent service must not inherit handover heartbeat' >&2
  exit 1
fi
grep -Fq 'Test-PersistentServiceActive' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'Stop-PersistentService' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'if ($persistentServiceWasActive)' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'Offline rollback selected unexpected connector' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq '$isExcluded=$Excluded -contains $id' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
if grep -Fq '$excluded=$Excluded -contains $id' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"; then
  echo 'case-insensitive Excluded shadowing regression detected' >&2
  exit 1
fi
grep -Fq -- '--oracle-drain' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq "Join-Path \$runRoot 'retention-result.json'" "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'removedReleases=' "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1"
grep -Fq 'deploy/common/prune-mcp-v3-local.mjs' "$root/deploy/linux/Update-McpAccessStack.sh"
grep -Fq 'deploy/common/prune-mcp-v3-local.mjs' "$root/deploy/linux/Install-McpAccessStack.sh"
grep -Fq 'EnvironmentFile=%h/edge-connector.env' "$unit"
grep -Fq 'ExecStart=%h/current/deploy/linux/Start-McpEdgeConnector.sh --from-environment' "$unit"
grep -Fq 'Restart=always' "$unit"
if grep -Fq 'ProtectKernelModules=true' "$unit"; then
  echo 'ProtectKernelModules=true is not compatible with the user-systemd execution node' >&2
  exit 1
fi
grep -Fq 'WantedBy=default.target' "$unit"
unit_fixture="$tmp/mcp-access-stack-edge-connector.service"
cp "$unit" "$unit_fixture"
sed -i "s#^WorkingDirectory=.*#WorkingDirectory=$project#" "$unit_fixture"
sed -i 's#^ExecStart=.*#ExecStart=/bin/true#' "$unit_fixture"
chmod 644 "$unit_fixture"
systemd-analyze verify "$unit_fixture" >/dev/null 2>&1 || {
  echo 'systemd unit validation failed' >&2
  systemd-analyze verify "$unit_fixture" >&2 || true
  exit 1
}

if command -v pwsh >/dev/null 2>&1; then
  pwsh -NoLogo -NoProfile -NonInteractive -File "$root/deploy/linux/Test-McpAccessStackCutoverHealth.ps1"
fi

# Exercise the lifetime selected by the real starter on an ephemeral hosted
# runner only. No release, credential, network, persistent service or VM.
if [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]; then
  (
    set -euo pipefail
    [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
    uid="$(id -u)"
    [[ "$uid" != 0 && -f /sys/fs/cgroup/cgroup.controllers ]]
    export XDG_RUNTIME_DIR="/run/user/$uid"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    manager="user@$uid.service"
    probe="mcp-test-cutover-$(cat /proc/sys/kernel/random/uuid)"
    started=0
    owned=()
    cleanup_cutover_probe() {
      for u in "${owned[@]}"; do systemctl --user stop "$u" 2>/dev/null || true; done
      if (( started )); then sudo -n /usr/bin/systemctl stop "$manager"; fi
    }
    trap cleanup_cutover_probe EXIT
    if ! systemctl is-active --quiet "$manager"; then
      # Same disposable current-UID manager as the canonical Linux scope test.
      sudo -n /usr/bin/systemctl start "$manager"
      started=1
    fi
    for _ in {1..50}; do [[ -S "$XDG_RUNTIME_DIR/bus" ]] && break; sleep 0.1; done
    test -S "$XDG_RUNTIME_DIR/bus"
    systemctl --user start dbus.socket dbus.service
    systemctl --user show --property=Version --value
    starter="$root/deploy/linux/Start-McpAccessStackCutover.sh"
    grep -Fq -- '--property=ExitType=cgroup' "$starter"
    grep -Fq -- '--property=RuntimeMaxSec=600' "$starter"
    mkdir -p "$tmp/hold/deploy/linux"
    printf '%s\n' 'exec /usr/bin/sleep 45' > "$tmp/hold/deploy/linux/Start-McpEdgeConnector.sh"
    cat > "$tmp/hold/probe.ps1" <<'PS'
param($Source,$Mode)
$ErrorActionPreference='Stop'
$tokens=$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($Source,[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'Broker parse failed.' }
foreach ($name in @('Start-Connector','Stop-Connector')) {
  $fn=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
  . ([scriptblock]::Create($fn.Extent.Text))
}
$installationRoot=$projectRoot=$PSScriptRoot
$edgeBaseUrl=$allowedOrigins='https://fixture.invalid'
$connectorTokenFile=$policyPath='unused'
$maxConcurrentRequests=1
$children=foreach ($role in @('handover','rollback')) {
  Start-Connector $PSScriptRoot "$PSScriptRoot/$role" "$PSScriptRoot/$Mode-$role"
}
if ($children.Count -ne 2 -or $children[0].HasExited -or $children[1].HasExited) { throw 'Probe startup failed.' }
[IO.File]::WriteAllLines("$PSScriptRoot/$Mode.pids",[string[]]$children.Id)
if ($Mode -eq 'retain') { exit 1 }
foreach ($child in $children) { Stop-Connector $child }
if (!$children[0].HasExited -or !$children[1].HasExited) { throw 'Probe cleanup failed.' }
[IO.File]::WriteAllText("$PSScriptRoot/clean.ok",'ok')
PS
    for mode in retain clean; do
      name="$probe-$mode.service"
      systemd-run --user --quiet --collect --unit "$name" --property=Type=exec \
        --property=ExitType=cgroup --property=RuntimeMaxSec=30 \
        flock --close --timeout 3 "$tmp/hold/lock" "$(command -v pwsh)" -NoProfile -NonInteractive -File \
          "$tmp/hold/probe.ps1" "$root/deploy/linux/Invoke-McpAccessStackCutoverBroker.ps1" "$mode"
      owned+=("$name")
      for _ in {1..120}; do
        if [[ -s "$tmp/hold/$mode.pids" ]] && [[ "$(systemctl --user show "$name" -p MainPID --value 2>/dev/null || true)" == 0 ]]; then break; fi
        sleep 0.1
      done
      mapfile -t children < "$tmp/hold/$mode.pids"
      [[ ${#children[@]} == 2 ]]
      if [[ "$mode" == retain ]]; then
        [[ "$(systemctl --user show "$name" -p MainPID --value)" == 0 ]]
        [[ "$(systemctl --user show "$name" -p ExecMainStatus --value)" == 1 ]]
        for pid in "${children[@]}"; do
          [[ "$pid" =~ ^[1-9][0-9]*$ ]]
          grep -Fq "/$name" "/proc/$pid/cgroup"
        done
        systemctl --user stop "$name"
      else
        test -s "$tmp/hold/clean.ok"
      fi
      for pid in "${children[@]}"; do
        for _ in {1..20}; do [[ ! -e "/proc/$pid" ]] && break; sleep 0.1; done
        [[ ! -e "/proc/$pid" ]]
      done
      owned=()
      printf 'CUTOVER_LIFETIME_%s_PASS children=2 residue=0\n' "$mode"
    done
  )
fi

node --test "$root/deploy/linux/archive-release-candidate.test.mjs" "$root/deploy/common/prune-mcp-v3-local.test.mjs"

printf 'LINUX_EDGE_CONNECTOR_RUNTIME_TEST=PASS\n'
