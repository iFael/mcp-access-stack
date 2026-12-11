[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ArchivePath,
    [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')][string]$ExpectedReleaseId,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$ExpectedCommit
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PublicDistribution.Common.ps1')
. (Join-Path $PSScriptRoot 'WindowsExecutionNode.Common.ps1')
Assert-McpPublicWindowsX64

$archive = [IO.Path]::GetFullPath($ArchivePath)
$checksum = (Get-Content -LiteralPath "$archive.sha256" -Raw).Trim() -split '\s+'
$actual = Get-McpPublicSha256 -Path $archive -Phase archive
if ($checksum.Length -ne 2 -or $checksum[0] -cne $actual -or
    $checksum[1] -cne ('*' + [IO.Path]::GetFileName($archive))) {
    throw 'Windows archive SHA-256 validation failed.'
}

# Exercise the shipped stager, not a substitute implementation. Never
# connect or promote a runtime, or use an existing installation.
$root = Join-Path ([IO.Path]::GetTempPath()) ('mcp-archive-prepare-test-' + [guid]::NewGuid().ToString('N'))
$expanded = Join-Path $root 'expanded'
$installation = Join-Path $root 'App'
New-Item -ItemType Directory -Path $root | Out-Null
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $expanded)
    $manifests = @(Get-ChildItem -LiteralPath $expanded -Recurse -File -Filter 'distribution-manifest.ps1')
    if ($manifests.Count -ne 1) {
        throw 'The archive must contain exactly one distribution manifest.'
    }
    $packageRoot = Split-Path -Parent $manifests[0].FullName
    $stager = Join-Path $packageRoot 'deploy\windows\Stage-McpWindowsExecutionNodeCandidate.ps1'
    $stage = & $stager -DistributionRoot $packageRoot -InstallationRoot $installation `
        -ExpectedReleaseId $ExpectedReleaseId -Execute | ConvertFrom-Json
    if ($stage.status -cne 'ready' -or $stage.releaseId -cne $ExpectedReleaseId -or
        $stage.candidatePrepared -ne $true -or $stage.alreadyPrepared -ne $false -or
        $stage.activeChanged -ne $false) {
        throw 'Archive staging did not report a newly prepared candidate.'
    }

    $state = Read-McpWindowsExecutionNodeState -Path (Get-McpWindowsExecutionNodeStatePath -InstallationRoot $installation)
    if ($null -eq $state -or $null -ne $state.active -or $null -ne $state.previous -or
        $null -eq $state.candidate -or $state.candidate.releaseId -cne $ExpectedReleaseId) {
        throw 'Archive staging unexpectedly changed lifecycle pointers.'
    }

    $verified = Assert-McpWindowsExecutionNodeRelease `
        -ReleaseRoot (Join-Path $installation "releases\$ExpectedReleaseId") `
        -ExpectedReleaseId $ExpectedReleaseId -ExpectedCommit $ExpectedCommit
    if ($verified.executionManifestSha256 -cne $state.candidate.manifestSha256) {
        throw 'Archive candidate manifest does not match its lifecycle pointer.'
    }
    [pscustomobject]@{
        status = 'passed'
        releaseId = $ExpectedReleaseId
        sourceCommit = $ExpectedCommit
        candidateManifestSha256 = $state.candidate.manifestSha256
        timingsMs = $stage.timingsMs
        promoted = $false
    } | ConvertTo-Json -Depth 8 -Compress
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
