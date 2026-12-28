[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')]
    [string]$ReleaseId,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-f0-9]{40}$')]
    [string]$SourceCommit,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^v[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')]
    [string]$ReleaseTag,

    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory,

    [Parameter(Mandatory = $true)]
    [string]$ExecutionNodeNativeDirectory,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^https://')]
    [string]$EdgeBaseUrl,

    [ValidateRange(0, 9223372036854775807)]
    [long]$BuildRunId = 0,

    [ValidateSet('Public release', 'Companion-only distribution')]
    [string]$WorkflowName = 'Public release',

    [switch]$RequireBundledNodeLicense
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-McpPackedNodeLicense {
    param([string]$ArchivePath, [string]$ReleaseId, [string]$ExpectedSha256)

    $entryName = "releases/$ReleaseId/runtime/node/LICENSE"
    $zip = [IO.Compression.ZipFile]::OpenRead($ArchivePath)
    try {
        $entries = @($zip.Entries | Where-Object {
            [string]::Equals($_.FullName.Replace('\', '/'), $entryName, [StringComparison]::OrdinalIgnoreCase)
        })
        if ($entries.Count -ne 1 -or $entries[0].FullName.Replace('\', '/') -cne $entryName -or
            $entries[0].Length -le 0 -or $entries[0].Length -gt 512KB) {
            throw 'The public ZIP does not contain one bounded canonical Node LICENSE entry.'
        }
        $bytes = [byte[]]::new([int]$entries[0].Length)
        $stream = $entries[0].Open()
        try {
            $stream.ReadExactly($bytes, 0, $bytes.Length)
            if ($stream.ReadByte() -ne -1) { throw 'The Node LICENSE entry exceeds its recorded length.' }
        }
        finally { $stream.Dispose() }
        $sha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
        if ($sha -cne $ExpectedSha256) { throw 'The packed Node LICENSE does not match the immutable manifest.' }
    }
    finally { $zip.Dispose() }
}

$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$output = [System.IO.Path]::GetFullPath($OutputDirectory)
$executionNodeNative = [System.IO.Path]::GetFullPath($ExecutionNodeNativeDirectory)
try {
    $edgeUri = [Uri]$EdgeBaseUrl
}
catch {
    throw 'EdgeBaseUrl must be a valid HTTPS origin.'
}
if (-not $edgeUri.IsAbsoluteUri -or
    $edgeUri.Scheme -ne 'https' -or
    -not [string]::IsNullOrWhiteSpace($edgeUri.UserInfo) -or
    -not [string]::IsNullOrWhiteSpace($edgeUri.Query) -or
    -not [string]::IsNullOrWhiteSpace($edgeUri.Fragment) -or
    $edgeUri.AbsolutePath -ne '/') {
    throw 'EdgeBaseUrl must be a credential-free HTTPS origin with no path, query or fragment.'
}
$edgeOrigin = $edgeUri.GetLeftPart([UriPartial]::Authority) + '/'
$publicCommonPath = Join-Path $root 'deploy\windows\PublicDistribution.Common.ps1'
. $publicCommonPath
$stage = Join-Path $output 'stage'
$releaseSource = Join-Path $root "releases\$ReleaseId"
if (-not (Test-Path -LiteralPath $releaseSource -PathType Container)) {
    throw "Immutable release was not found: $ReleaseId"
}
function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Content
    )
    $directory = Split-Path -Parent $Path
    if ($directory) { New-Item -ItemType Directory -Force -Path $directory | Out-Null }
    [IO.File]::WriteAllText(
        [IO.Path]::GetFullPath($Path),
        $Content,
        [Text.UTF8Encoding]::new($false)
    )
}

function Copy-RelativeFile {
    param([Parameter(Mandatory = $true)][string]$RelativePath)
    $source = Join-Path $root $RelativePath
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "Required public runtime file is missing: $RelativePath"
    }
    $target = Join-Path $stage $RelativePath
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath $source -Destination $target
}

function New-DataScript {
    param(
        [Parameter(Mandatory = $true)][object]$Value,
        [Parameter(Mandatory = $true)][string]$Path
    )
    $json = $Value | ConvertTo-Json -Depth 16 -Compress
    $base64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    $script = @(
        '$json = [Text.Encoding]::UTF8.GetString(',
        "    [Convert]::FromBase64String('$base64')",
        ')',
        '$json | ConvertFrom-Json'
    ) -join [Environment]::NewLine
    Write-Utf8NoBom -Path $Path -Content ($script + [Environment]::NewLine)
}

if (Test-Path -LiteralPath $output) {
    Remove-Item -LiteralPath $output -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $stage | Out-Null

$runtimeFiles = @(
    'package.json',
    'config\workspace-policy.example.json',
    'deploy\common\select-mcp-v3-release.mjs',
    'deploy\common\prune-mcp-v3-local.mjs',
    'deploy\windows\Install-McpAccessStack.ps1',
    'deploy\windows\Install-McpV3Local.ps1',
    'deploy\windows\Install-McpV3LocalTask.ps1',
    'deploy\windows\Install-McpV3LocalUpdateTask.ps1',
    'deploy\windows\Invoke-McpV3LocalReleaseSwitch.ps1',
    'deploy\windows\Invoke-McpV3LocalUpdateTask.ps1',
    'deploy\windows\Start-McpV3LocalUpdate.ps1',
    'deploy\windows\Update-McpV3Local.ps1',
    'deploy\windows\Uninstall-McpV3Local.ps1',
    'deploy\windows\Start-McpAccessStackCutover.ps1',
    'deploy\windows\Invoke-McpAccessStackCutoverBroker.ps1',
    'deploy\windows\PublicDistribution.Common.ps1',
    'deploy\windows\WindowsExecutionNode.Common.ps1',
    'deploy\windows\Stage-McpWindowsExecutionNodeCandidate.ps1',
    'deploy\windows\Install-McpEdgeConnectorTask.ps1',
    'deploy\windows\Repair-McpEdgeConnectorTask.ps1',
    'deploy\windows\Install-McpBrowserWorkerTask.ps1',
    'deploy\windows\Start-McpEdgeConnector.ps1',
    'deploy\windows\Invoke-McpWindowsExecutionNodeCutover.ps1',
    'deploy\windows\Update-McpAccessStack.ps1',
    'operations\validation\Initialize-ValidationTools.ps1'

)
foreach ($relative in $runtimeFiles) {
    Copy-RelativeFile -RelativePath $relative
}

$releaseTargetParent = Join-Path $stage 'releases'
New-Item -ItemType Directory -Force -Path $releaseTargetParent | Out-Null
Copy-Item -LiteralPath $releaseSource -Destination $releaseTargetParent -Recurse
$releaseTarget = Join-Path $releaseTargetParent $ReleaseId
# Exact, pinned host enrollment artifacts consumed by the owner companion.
& node (Join-Path $root 'tooling/release/build-credential-qualification-runtime.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Pinned credential qualification runtime build failed.' }
foreach ($relative in @(
    'tooling\remote-host-enrollment.py',
    'tooling\remote-host-admin.py',
    'tooling\oracle-runtime-maintenance.py',
    'tooling\update-control-oracle-runtime.mjs',
    'deploy\linux\mcp-v3-oracle-runtime-maintenance@.service',
    'deploy\linux\01-mcp-v3-oracle-runtime-maintenance.rules',
    'deploy\linux\Install-McpV3RemoteHostAdmin.sh',
    'deploy\linux\mcp-v3-remote-host-admin.socket',
    'deploy\linux\mcp-v3-remote-host-admin@.service',
    'deploy\linux\mcp-v3-remote-host-admin-shell',
    'deploy\linux\mcp-v3-remote-host-admin.sudoers',
    'deploy\linux\Install-McpV3CredentialQualificationBootstrap.sh',
    'deploy\linux\mcp-v3-root-credential-qualification',
    'tooling\credential-service-dispatcher.py',
    'deploy\linux\mcp-v3-credential-provision.socket',
    'deploy\linux\mcp-v3-credential-provision@.service',
    'deploy\linux\mcp-v3-credential-qualification.service',
    'services\mcp-gateway\dist\credentials\qualification-runtime.js'
)) {
    $source = Join-Path $root $relative
    $target = Join-Path $releaseTarget $relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath $source -Destination $target
}
$edgeLauncherSource = Join-Path $stage 'deploy\windows\Start-McpEdgeConnector.ps1'
$edgeLauncherTarget = Join-Path $releaseTarget 'deploy\windows\Start-McpEdgeConnector.ps1'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $edgeLauncherTarget) | Out-Null
Copy-Item -LiteralPath $edgeLauncherSource -Destination $edgeLauncherTarget
$edgeRecoveryReleaseFiles = @(
    'Repair-McpEdgeConnectorTask.ps1',
    'Install-McpV3Local.ps1',
    'Install-McpV3LocalTask.ps1',
    'Install-McpV3LocalUpdateTask.ps1',
    'Invoke-McpV3LocalReleaseSwitch.ps1',
    'Invoke-McpV3LocalUpdateTask.ps1',
    'Start-McpV3LocalUpdate.ps1',
    'Update-McpV3Local.ps1',
    'Uninstall-McpV3Local.ps1',
    'Update-McpAccessStack.ps1',
    'Start-McpAccessStackCutover.ps1',
    'Invoke-McpAccessStackCutoverBroker.ps1',
    'Invoke-McpWindowsExecutionNodeCutover.ps1',
    'Install-McpBrowserWorkerTask.ps1',
    'Install-McpEdgeConnectorTask.ps1',
    'PublicDistribution.Common.ps1',
    'WindowsExecutionNode.Common.ps1'
)
foreach ($name in $edgeRecoveryReleaseFiles) {
    $source = Join-Path $stage ("deploy\windows\$name")
    $target = Join-Path $releaseTarget ("deploy\windows\$name")
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath $source -Destination $target -Force
}
$catalogSelectorTarget = Join-Path $releaseTarget 'deploy\common\select-mcp-v3-release.mjs'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $catalogSelectorTarget) | Out-Null
Copy-Item -LiteralPath (Join-Path $stage 'deploy\common\select-mcp-v3-release.mjs') -Destination $catalogSelectorTarget
Copy-Item -LiteralPath (Join-Path $stage 'deploy\common\prune-mcp-v3-local.mjs') -Destination (Join-Path (Split-Path -Parent $catalogSelectorTarget) 'prune-mcp-v3-local.mjs')
$releaseManifestPath = Join-Path $releaseTarget 'manifest.json'
$releaseManifest = Get-Content -LiteralPath $releaseManifestPath -Raw | ConvertFrom-Json
if ([string]$releaseManifest.releaseId -ne $ReleaseId -or
    [string]$releaseManifest.commit -ne $SourceCommit -or
    $releaseManifest.testsPassed -ne $true -or
    $releaseManifest.dirty -eq $true) {
    throw 'Immutable release identity or validation evidence does not match the requested public distribution.'
}

$expectedNativeArtifacts = @(
    'McpEdgeHost.exe',
    'McpNodeHostLauncher.exe',
    'McpCredentialBroker.exe',
    'McpElevationBroker.exe'
)
foreach ($name in $expectedNativeArtifacts) {
    $source = Join-Path $executionNodeNative $name
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "Prebuilt Windows execution-node artifact is missing: $name"
    }
}

$nativeTarget = Join-Path $releaseTarget 'native'
$compatTarget = Join-Path $releaseTarget 'compat'
New-Item -ItemType Directory -Force -Path $nativeTarget, $compatTarget | Out-Null
Copy-Item -LiteralPath (Join-Path $executionNodeNative 'McpEdgeHost.exe') -Destination (Join-Path $nativeTarget 'McpEdgeHost.exe')
Copy-Item -LiteralPath (Join-Path $executionNodeNative 'McpNodeHostLauncher.exe') -Destination (Join-Path $compatTarget 'McpNodeHostLauncher.exe')
Copy-Item -LiteralPath (Join-Path $executionNodeNative 'McpCredentialBroker.exe') -Destination (Join-Path $compatTarget 'McpCredentialBroker.exe')
Copy-Item -LiteralPath (Join-Path $executionNodeNative 'McpElevationBroker.exe') -Destination (Join-Path $nativeTarget 'McpElevationBroker.exe')

$nodeVersion = [string]$releaseManifest.nodeVersion
if ($nodeVersion -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
    throw 'Immutable release contains an invalid Node.js version.'
}
$nodeRuntimeTarget = Join-Path $releaseTarget 'runtime\node'
$nodeLicenseHash = $null
if ($RequireBundledNodeLicense) {
    $licenseRecords = @($releaseManifest.fileHashes | Where-Object { [string]$_.path -ieq 'runtime/node/LICENSE' })
    if ($licenseRecords.Count -ne 1 -or [string]$licenseRecords[0].path -cne 'runtime/node/LICENSE' -or
        [string]$licenseRecords[0].sha256 -cnotmatch '^[a-f0-9]{64}$') {
        throw 'The immutable manifest does not attest one canonical Node LICENSE.'
    }
    $nodeLicenseHash = [string]$licenseRecords[0].sha256
    $notice = Get-Item -LiteralPath (Join-Path $nodeRuntimeTarget 'LICENSE') -ErrorAction Stop
    if ($notice.PSIsContainer -or ($notice.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
        $notice.Length -le 0 -or $notice.Length -gt 512KB -or
        (Get-FileHash -LiteralPath $notice.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -cne $nodeLicenseHash) {
        throw 'The staged Node LICENSE does not match the immutable manifest.'
    }
}
$nodeExecutableTarget = Join-Path $nodeRuntimeTarget 'node.exe'
if (-not (Test-Path -LiteralPath $nodeExecutableTarget -PathType Leaf)) {
    throw "Immutable release is missing bundled Node.js runtime: $nodeVersion"
}
$observedNodeVersion = @(& $nodeExecutableTarget --version)
if ($LASTEXITCODE -ne 0 -or $observedNodeVersion.Count -ne 1 -or [string]$observedNodeVersion[0] -ne $nodeVersion) {
    throw 'Bundled Node.js runtime does not match immutable release metadata.'
}

if ($BuildRunId -gt 0) {
    $publicBuild = [ordered]@{
        provider = 'github-actions'
        workflowName = $WorkflowName
        runId = $BuildRunId
        commit = $SourceCommit
        assembledAt = [DateTimeOffset]::UtcNow.ToString('O')
    }
    if ($releaseManifest.PSObject.Properties['publicBuild']) {
        $releaseManifest.publicBuild = $publicBuild
    }
    else {
        $releaseManifest | Add-Member -NotePropertyName publicBuild -NotePropertyValue $publicBuild
    }
}
$releaseManifest | ConvertTo-Json -Depth 32 | Set-Content -LiteralPath $releaseManifestPath -Encoding UTF8

    function New-ExecutionNodeArtifactRecord {
        param(
            [Parameter(Mandatory = $true)][string]$Id,
            [Parameter(Mandatory = $true)][ValidateSet('edge-runtime', 'browser-worker', 'shared')][string]$Owner,
            [Parameter(Mandatory = $true)][string]$RelativePath,
            [Parameter(Mandatory = $true)][bool]$AuthenticodeRequired
        )
        $absolutePath = Join-Path $releaseTarget ($RelativePath.Replace('/', '\'))
        if (-not (Test-Path -LiteralPath $absolutePath -PathType Leaf)) {
            throw "Execution-node artifact is missing: $RelativePath"
        }
        $item = Get-Item -LiteralPath $absolutePath
        return [ordered]@{
            id = $Id
            owner = $Owner
            path = $RelativePath
            sha256 = (Get-FileHash -LiteralPath $absolutePath -Algorithm SHA256).Hash.ToLowerInvariant()
            sizeBytes = [long]$item.Length
            authenticodeRequired = $AuthenticodeRequired
        }
    }

    $executionNodeManifest = [ordered]@{
        version = 2
        releaseId = $ReleaseId
        commit = $SourceCommit
        platform = 'win32-x64'
        createdAt = [DateTimeOffset]::UtcNow.ToString('O')
        runtimeMode = 'bundled-node'
        integrityRoot = 'sha256-distribution-manifest'
        services = @(
            [ordered]@{ id = 'edge-runtime'; entryArtifactId = 'edge-host' },
            [ordered]@{ id = 'browser-worker'; entryArtifactId = 'node-host-launcher' },
            [ordered]@{ id = 'local-companion'; entryArtifactId = 'node-host-launcher' }
        )
        artifacts = @(
            (New-ExecutionNodeArtifactRecord -Id 'edge-host' -Owner 'edge-runtime' -RelativePath 'native/McpEdgeHost.exe' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'edge-connector' -Owner 'edge-runtime' -RelativePath 'node_modules/@vs-code-gpt/remote-mcp-gateway/dist/edge-connector-cli.js' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'edge-validation-launcher' -Owner 'edge-runtime' -RelativePath 'deploy/windows/Start-McpEdgeConnector.ps1' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'browser-worker-server' -Owner 'browser-worker' -RelativePath 'services/browser-worker/dist/server.js' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'local-companion-runtime' -Owner 'shared' -RelativePath 'node_modules/@vs-code-gpt/remote-mcp-gateway/dist/companion-cli.js' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'node-host-launcher' -Owner 'shared' -RelativePath 'compat/McpNodeHostLauncher.exe' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'browser-credential-broker' -Owner 'browser-worker' -RelativePath 'compat/McpCredentialBroker.exe' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'elevation-broker' -Owner 'shared' -RelativePath 'native/McpElevationBroker.exe' -AuthenticodeRequired $false),
            (New-ExecutionNodeArtifactRecord -Id 'node-runtime' -Owner 'shared' -RelativePath 'runtime/node/node.exe' -AuthenticodeRequired $false)
        )
    }
    $executionNodeManifestPath = Join-Path $releaseTarget 'execution-node-manifest.json'
    Write-Utf8NoBom `
        -Path $executionNodeManifestPath `
        -Content (($executionNodeManifest | ConvertTo-Json -Depth 16) + [Environment]::NewLine)
    $executionNodeIdentity = [ordered]@{
        schemaVersion = 2
        manifestPath = 'execution-node-manifest.json'
        manifestSha256 = (Get-FileHash -LiteralPath $executionNodeManifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    if ($releaseManifest.PSObject.Properties['executionNode']) {
        $releaseManifest.executionNode = $executionNodeIdentity
    }
    else {
        $releaseManifest | Add-Member -NotePropertyName executionNode -NotePropertyValue $executionNodeIdentity
    }

    $releaseFiles = @(
        Get-ChildItem -LiteralPath $releaseTarget -Recurse -File |
            Where-Object {
                $_.FullName -notmatch '[\\/]node_modules[\\/]' -and
                $_.Name -ne 'manifest.json' -and
                $_.Name -ne 'release-attestation.ps1'
            } |
            Sort-Object FullName |
            ForEach-Object {
                [ordered]@{
                    path = $_.FullName.Substring($releaseTarget.Length).TrimStart('\', '/').Replace('\', '/')
                    sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                }
            }
    )
    $releaseManifest.fileHashes = $releaseFiles
    Write-Utf8NoBom `
        -Path $releaseManifestPath `
        -Content (($releaseManifest | ConvertTo-Json -Depth 32) + [Environment]::NewLine)

    $releaseAttestation = [ordered]@{
        schemaVersion = 2
        releaseId = $ReleaseId
        commit = $SourceCommit
        createdAt = [DateTimeOffset]::UtcNow.ToString('O')
        manifestSha256 = (Get-FileHash -LiteralPath $releaseManifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $releaseAttestationPath = Join-Path $releaseTarget 'release-attestation.ps1'
    New-DataScript -Value $releaseAttestation -Path $releaseAttestationPath

    $distributionFiles = @(
        Get-ChildItem -LiteralPath $stage -Recurse -File |
            Where-Object { $_.Name -ne 'distribution-manifest.ps1' } |
            Sort-Object FullName |
            ForEach-Object {
                [ordered]@{
                    path = $_.FullName.Substring($stage.Length).TrimStart('\', '/').Replace('\', '/')
                    sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                }
            }
    )
    $distributionManifest = [ordered]@{
        schemaVersion = 2
        platform = 'windows-x64'
        releaseId = $ReleaseId
        version = $ReleaseId
        commit = $SourceCommit
        edgeBaseUrl = $edgeOrigin
        createdAt = [DateTimeOffset]::UtcNow.ToString('O')
        files = $distributionFiles
    }
    $distributionManifestPath = Join-Path $stage 'distribution-manifest.ps1'
    New-DataScript -Value $distributionManifest -Path $distributionManifestPath

$assetPath = Join-Path $output "$ReleaseTag-windows-x64.zip"
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $assetPath -CompressionLevel Optimal
if ($RequireBundledNodeLicense) {
    Assert-McpPackedNodeLicense -ArchivePath $assetPath -ReleaseId $ReleaseId -ExpectedSha256 $nodeLicenseHash
}
$assetHash = (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant()
$hashPath = "$assetPath.sha256"
Write-Utf8NoBom -Path $hashPath -Content ("$assetHash *$([IO.Path]::GetFileName($assetPath))$([Environment]::NewLine)")

[pscustomobject]@{
    status = 'created'
    releaseId = $ReleaseId
    commit = $SourceCommit
    asset = $assetPath
    assetSha256 = $assetHash
    hashAsset = $hashPath
    stageFileCount = @(Get-ChildItem -LiteralPath $stage -Recurse -File).Count
    stageBytes = [long]((Get-ChildItem -LiteralPath $stage -Recurse -File | Measure-Object Length -Sum).Sum)
} | ConvertTo-Json -Compress
