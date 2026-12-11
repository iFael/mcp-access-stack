[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'Published companion diagnostic requires an isolated GitHub-hosted Windows runner.'
}

# Deliberately pin the incident's published package; do not resolve latest.
$releaseId = '1.1.0-companion.48810975388'
$tag = "v$releaseId"
$sourceCommit = 'e303280d6f7533632535e463aca445d6e979c65d'
$updater = Join-Path $PSScriptRoot 'Update-McpAccessStack.ps1'
. (Join-Path $PSScriptRoot 'PublicDistribution.Common.ps1')
. (Join-Path $PSScriptRoot 'WindowsExecutionNode.Common.ps1')

# Never use a real installation, user data, enrollment or production credentials.
$root = Join-Path $env:RUNNER_TEMP ('mcp-published-prepare-test-' + [guid]::NewGuid().ToString('N'))
$installation = Join-Path $root 'App'
New-Item -ItemType Directory -Path $installation -Force | Out-Null
try {
    Write-Output "Checking official prepare for $tag in an empty test installation."
    $result = & $updater -Repository 'iFael/mcp-access-stack' `
        -InstallationRoot $installation -Tag $tag -Execute | ConvertFrom-Json
    if ($result.downloaded -ne $true -or $result.candidatePrepared -ne $true -or
        $result.releaseId -cne $releaseId -or $result.promoted -ne $false -or
        $result.alreadyPrepared -ne $false) {
        throw 'Official updater did not report a newly prepared, unpromoted candidate.'
    }

    $state = Read-McpWindowsExecutionNodeState -Path (Get-McpWindowsExecutionNodeStatePath -InstallationRoot $installation)
    if ($null -eq $state -or $null -ne $state.active -or $null -ne $state.previous -or
        $null -eq $state.candidate -or $state.candidate.releaseId -cne $releaseId) {
        throw 'Prepare unexpectedly changed lifecycle pointers.'
    }

    $release = Join-Path $installation "releases\$releaseId"
    $verified = Assert-McpWindowsExecutionNodeRelease -ReleaseRoot $release `
        -ExpectedReleaseId $releaseId -ExpectedCommit $sourceCommit
    if ($verified.executionManifestSha256 -cne $state.candidate.manifestSha256) {
        throw 'Prepared candidate manifest does not match its lifecycle pointer.'
    }

    [pscustomobject]@{
        status = 'passed'
        releaseId = $releaseId
        sourceCommit = $sourceCommit
        candidateManifestSha256 = $state.candidate.manifestSha256
        timingsMs = $result.timingsMs
        promoted = $false
    } | ConvertTo-Json -Depth 8 -Compress
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
