[CmdletBinding(DefaultParameterSetName = 'Fixture')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Package')]
    [string]$ReleaseRoot,

    [Parameter(Mandatory = $true, ParameterSetName = 'Package')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')]
    [string]$ExpectedManifestSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# This test runs the compiled host in validation-only mode on an isolated Windows CI runner.
# No connector, Node child, task installation, network request or real credential is needed.
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('mcp-edge-host-contract-' + [guid]::NewGuid().ToString('N'))
$projectRoot = Join-Path $fixtureRoot 'project'
$runtimeRoot = Join-Path $fixtureRoot 'runtime'
$tokenFile = Join-Path $runtimeRoot 'connector-token.txt'
$policyPath = Join-Path $runtimeRoot 'policy.json'

function Invoke-EdgeHostValidation {
    param(
        [string]$Root,
        [string]$ManifestHash,
        [string]$ExpectedError = ''
    )
    $startInfo = [Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = Join-Path $Root 'native\McpEdgeHost.exe'
    $startInfo.WorkingDirectory = $Root
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $arguments = @(
        '--release-root', $Root,
        '--project-root', $projectRoot,
        '--expected-manifest-sha256', $ManifestHash,
        '--runtime-root', $runtimeRoot,
        '--edge-base-url', 'https://example.invalid',
        '--connector-token-file', $tokenFile,
        '--policy-path', $policyPath,
        '--allowed-origins', 'https://chatgpt.com',
        '--max-concurrent-requests', '1',
        '--restart-count', '0',
        '--restart-interval-seconds', '1',
        '--browser-enabled', 'false',
        '--validate-only'
    )
    foreach ($argument in $arguments) {
        $startInfo.ArgumentList.Add([string]$argument)
    }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) { throw 'Edge host validation process did not start.' }
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(30000)) {
            $process.Kill()
            $process.WaitForExit()
            throw 'Edge host validation timed out.'
        }
        $stdout = $stdoutTask.GetAwaiter().GetResult().Trim()
        $stderr = $stderrTask.GetAwaiter().GetResult().Trim()
        if ($ExpectedError) {
            if ($process.ExitCode -eq 0 -or -not $stderr.Contains($ExpectedError)) {
                throw "Edge host did not reject the invalid contract as expected: $ExpectedError (exit=$($process.ExitCode), stderr=$stderr)"
            }
        }
        elseif ($process.ExitCode -ne 0 -or $stdout -ne 'mcp-edge-host-contract-v2') {
            throw "Edge host rejected the valid contract (exit=$($process.ExitCode), stderr=$stderr)"
        }
    }
    finally { $process.Dispose() }
}

try {
    New-Item -ItemType Directory -Path $projectRoot, $runtimeRoot -Force | Out-Null
    [IO.File]::WriteAllText($tokenFile, ('c' * 64))
    [IO.File]::WriteAllText($policyPath, '{}')

    if ($PSCmdlet.ParameterSetName -eq 'Package') {
        Invoke-EdgeHostValidation -Root ([IO.Path]::GetFullPath($ReleaseRoot)) -ManifestHash $ExpectedManifestSha256
        Write-Output 'Compiled Edge host accepted the verified distribution manifest.'
        return
    }

    $release = Join-Path $fixtureRoot 'release'
    $native = Join-Path $fixtureRoot 'native-build'
    $commit = 'a' * 40
    $releaseId = 'edge-host-contract-fixture'
    & (Join-Path $PSScriptRoot 'New-McpWindowsExecutionNodeArtifacts.ps1') -ReleaseId $releaseId -SourceCommit $commit -OutputDirectory $native | Out-Null
    $artifacts = @(
        @{ id = 'edge-host'; owner = 'edge-runtime'; path = 'native/McpEdgeHost.exe'; source = (Join-Path $native 'McpEdgeHost.exe') }
        @{ id = 'edge-connector'; owner = 'edge-runtime'; path = 'node_modules/@vs-code-gpt/remote-mcp-gateway/dist/edge-connector-cli.js'; source = $null }
        @{ id = 'edge-validation-launcher'; owner = 'edge-runtime'; path = 'deploy/windows/Start-McpEdgeConnector.ps1'; source = (Join-Path $PSScriptRoot 'Start-McpEdgeConnector.ps1') }
        @{ id = 'node-runtime'; owner = 'shared'; path = 'runtime/node/node.exe'; source = $null }
        @{ id = 'node-host-launcher'; owner = 'shared'; path = 'compat/McpNodeHostLauncher.exe'; source = (Join-Path $native 'McpNodeHostLauncher.exe') }
        @{ id = 'local-companion-runtime'; owner = 'shared'; path = 'node_modules/@vs-code-gpt/remote-mcp-gateway/dist/companion-cli.js'; source = $null }
    )
    $records = foreach ($artifact in $artifacts) {
        $path = Join-Path $release $artifact.path
        New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
        if ($artifact.source) { Copy-Item -LiteralPath $artifact.source -Destination $path }
        else { [IO.File]::WriteAllText($path, 'validation-only fixture') }
        [ordered]@{
            id = $artifact.id
            owner = $artifact.owner
            path = $artifact.path
            sizeBytes = [long](Get-Item -LiteralPath $path).Length
            sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
            authenticodeRequired = $false
        }
    }
    $manifestPath = Join-Path $release 'execution-node-manifest.json'
    [IO.File]::WriteAllText((Join-Path $release 'manifest.json'), (@{ releaseId = $releaseId; commit = $commit } | ConvertTo-Json))
    $edge = @{ id = 'edge-runtime'; entryArtifactId = 'edge-host' }
    $browser = @{ id = 'browser-worker'; entryArtifactId = 'node-host-launcher' }
    $companion = @{ id = 'local-companion'; entryArtifactId = 'node-host-launcher' }
    $manifest = [ordered]@{
        version = 2
        releaseId = $releaseId
        commit = $commit
        platform = 'win32-x64'
        runtimeMode = 'bundled-node'
        integrityRoot = 'sha256-distribution-manifest'
        services = @()
        artifacts = @($records)
    }
    $cases = @(
        @{ name = 'current'; services = @($edge, $browser, $companion); error = '' }
        @{ name = 'legacy'; services = @($edge, $browser); error = '' }
        @{ name = 'unknown service'; services = @($edge, $browser, @{ id = 'unknown'; entryArtifactId = 'node-host-launcher' }); error = 'service is missing or duplicated: local-companion' }
        @{ name = 'wrong companion entry'; services = @($edge, $browser, @{ id = 'local-companion'; entryArtifactId = 'edge-host' }); error = 'service entry artifact is invalid: local-companion' }
        @{ name = 'duplicate companion'; services = @($edge, $browser, $companion, $companion); error = 'unsupported logical service' }
        @{ name = 'missing browser'; services = @($edge, $companion); error = 'service is missing or duplicated: browser-worker' }
    )
    foreach ($case in $cases) {
        $manifest.services = $case.services
        [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 12))
        $hash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
        Invoke-EdgeHostValidation -Root $release -ManifestHash $hash -ExpectedError $case.error
        Write-Output "Edge host service contract PASS: $($case.name)"
    }
}
finally {
    if (Test-Path -LiteralPath $fixtureRoot) {
        Remove-Item -LiteralPath $fixtureRoot -Recurse -Force
    }
}
