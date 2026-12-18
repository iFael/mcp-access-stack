[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$DistributionRoot,

    [Parameter(Mandatory = $true)]
    [string]$InstallationRoot,

    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')]
    [string]$ExpectedReleaseId,

    [switch]$Execute,
    [switch]$AllowUnsignedDevelopment
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $Execute) {
    throw 'Execution-node candidate staging is intentionally gated. Re-run with -Execute.'
}

$publicCommonPath = Join-Path $PSScriptRoot 'PublicDistribution.Common.ps1'
$executionCommonPath = Join-Path $PSScriptRoot 'WindowsExecutionNode.Common.ps1'
if ([string]::IsNullOrWhiteSpace([string]$PSCommandPath)) {
    throw 'Execution-node stager must run as a script file.'
}
foreach ($bootstrapPath in @($PSCommandPath, $publicCommonPath, $executionCommonPath)) {
    if (-not (Test-Path -LiteralPath $bootstrapPath -PathType Leaf)) {
        throw "Required execution-node staging dependency is missing: $bootstrapPath"
    }
}

. $publicCommonPath
Assert-McpPublicFile `
    -Path $publicCommonPath `
    -AllowUnsignedDevelopment:$AllowUnsignedDevelopment
Assert-McpPublicFile `
    -Path $executionCommonPath `
    -AllowUnsignedDevelopment:$AllowUnsignedDevelopment
. $executionCommonPath

Assert-McpPublicWindowsX64

$distributionRoot = [System.IO.Path]::GetFullPath($DistributionRoot)
$installationRoot = [System.IO.Path]::GetFullPath($InstallationRoot)
if (-not (Test-Path -LiteralPath $distributionRoot -PathType Container)) {
    throw "Execution-node distribution root was not found: $distributionRoot"
}
function Test-McpPathContains {
    param(
        [Parameter(Mandatory = $true)][string]$Parent,
        [Parameter(Mandatory = $true)][string]$Child
    )
    $resolvedParent = [System.IO.Path]::GetFullPath($Parent).TrimEnd('\', '/')
    $resolvedChild = [System.IO.Path]::GetFullPath($Child).TrimEnd('\', '/')
    return $resolvedChild.Equals($resolvedParent, [StringComparison]::OrdinalIgnoreCase) -or
        $resolvedChild.StartsWith(
            $resolvedParent + [System.IO.Path]::DirectorySeparatorChar,
            [StringComparison]::OrdinalIgnoreCase
        )
}
if ((Test-McpPathContains -Parent $distributionRoot -Child $installationRoot) -or
    (Test-McpPathContains -Parent $installationRoot -Child $distributionRoot)) {
    throw 'Execution-node distribution and installation roots must not overlap.'
}
# Every file is hashed once against the distribution manifest here and once
# more after a copy (a move needs no second pass). The other checks reuse those hashes: hashing the whole
# release at every step took longer than the prepare timeout on Windows.
$timingsMs = [ordered]@{}
$phaseClock = [Diagnostics.Stopwatch]::StartNew()
function Complete-McpStagePhase {
    param([Parameter(Mandatory = $true)][string]$Name)
    $timingsMs[$Name] = [long]$phaseClock.ElapsedMilliseconds
    $phaseClock.Restart()
}

Assert-McpWindowsExecutionNodeNoReparsePoints -Root $distributionRoot

$distribution = Assert-McpPublicDistribution `
    -Root $distributionRoot `
    -AllowUnsignedDevelopment:$AllowUnsignedDevelopment
Assert-McpWindowsExecutionNodeDistributionCompleteness `
    -Root $distributionRoot `
    -Manifest $distribution
$releaseId = [string]$distribution.releaseId
$distributionCommit = [string]$distribution.commit
if ($distributionCommit -notmatch '^[a-f0-9]{40}$') {
    throw 'Signed distribution contains an invalid commit identity.'
}
if ($ExpectedReleaseId -and $releaseId -ne $ExpectedReleaseId) {
    throw 'Signed distribution releaseId does not match ExpectedReleaseId.'
}
$sourceRelease = Resolve-McpPublicChildPath `
    -Root $distributionRoot `
    -RelativePath ("releases/{0}" -f $releaseId)
if (-not (Test-Path -LiteralPath $sourceRelease -PathType Container)) {
    throw "Signed distribution is missing execution-node release: $releaseId"
}

Complete-McpStagePhase -Name 'distributionHashes'

$releaseHashes = Get-McpWindowsExecutionNodeReleaseHashes `
    -DistributionManifest $distribution `
    -ReleaseId $releaseId
$sourceVerification = Assert-McpWindowsExecutionNodeRelease `
    -ReleaseRoot $sourceRelease `
    -ExpectedReleaseId $releaseId `
    -ExpectedCommit $distributionCommit `
    -AllowUnsignedDevelopment:$AllowUnsignedDevelopment `
    -VerifiedFileHashes $releaseHashes
Complete-McpStagePhase -Name 'sourceRelease'

function Assert-McpManagedDirectoryBoundary {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Execution-node managed directory must not be a reparse point: $Path"
    }
}

function Move-McpWindowsExecutionNodeDirectoryWithRetry {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination,
        # A confirmed transient filesystem conflict can clear within the existing budget.
        [int]$MaxAttempts = 24,
        [int]$BaseDelayMilliseconds = 500
    )

    if ($MaxAttempts -lt 1 -or $MaxAttempts -gt 32 -or $BaseDelayMilliseconds -lt 1) {
        throw 'Execution-node directory move retry settings are invalid.'
    }

    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        if (Test-Path -LiteralPath $Destination) {
            throw "Execution-node release target appeared during staging: $Destination"
        }
        try {
            [IO.Directory]::Move($Source, $Destination)
            return
        }
        catch {
            # Fail closed on permission denials, even if wrapped. Only the positively
            # identified Windows sharing/lock violations can use the bounded retry.
            if ($_.CategoryInfo.Category -eq [Management.Automation.ErrorCategory]::PermissionDenied) {
                throw
            }
            $failure = $_.Exception
            $isTransient = $false
            for ($cause = $failure; $null -ne $cause; $cause = $cause.InnerException) {
                if ($cause -is [System.UnauthorizedAccessException] -or $cause.HResult -eq -2147024891) {
                    throw
                }
                if ($cause -is [IO.IOException] -and $cause.HResult -in @(-2147024864, -2147024863)) {
                    $isTransient = $true
                }
            }
            if (-not $isTransient) { throw }
            if ($failure -is [System.Management.Automation.MethodInvocationException] -and $failure.InnerException) {
                $failure = $failure.InnerException
            }
            if ($attempt -ge $MaxAttempts) {
                throw ("Execution-node candidate directory move failed after {0} attempts. source={1} destination={2} lastError={3}" -f `
                    $MaxAttempts, $Source, $Destination, $failure.Message)
            }
            $delay = [Math]::Min($BaseDelayMilliseconds * $attempt, 10000)
            Start-Sleep -Milliseconds $delay
        }
    }
}

New-Item -ItemType Directory -Force -Path $installationRoot | Out-Null
Assert-McpManagedDirectoryBoundary -Path $installationRoot
$releasesRoot = Join-Path $installationRoot 'releases'
$stateRoot = Join-Path $installationRoot 'state'
New-Item -ItemType Directory -Force -Path $releasesRoot, $stateRoot | Out-Null
Assert-McpManagedDirectoryBoundary -Path $releasesRoot
Assert-McpManagedDirectoryBoundary -Path $stateRoot

$targetRelease = Resolve-McpPublicChildPath `
    -Root $releasesRoot `
    -RelativePath $releaseId
$statePath = Get-McpWindowsExecutionNodeStatePath -InstallationRoot $installationRoot
$lockPath = Join-Path $stateRoot 'state.lock'
$operationMutex = $null
$lockStream = $null
$stagingPath = $null
try {
    $operationMutex = Enter-McpWindowsExecutionNodeOperationMutex -InstallationRoot $installationRoot
    try {
        $lockStream = [IO.File]::Open(
            $lockPath,
            [IO.FileMode]::OpenOrCreate,
            [IO.FileAccess]::ReadWrite,
            [IO.FileShare]::None
        )
    }
    catch [IO.IOException] {
        throw 'Another execution-node staging operation is already active.'
    }

    $state = Read-McpWindowsExecutionNodeState -Path $statePath
    if ($null -ne $state -and $null -ne $state.active -and
        [string]$state.active.releaseId -eq $releaseId) {
        throw 'Candidate staging cannot target the currently active execution-node release.'
    }

    $materialized = $false
    if (Test-Path -LiteralPath $targetRelease) {
        if (-not (Test-Path -LiteralPath $targetRelease -PathType Container)) {
            throw "Execution-node release target exists but is not a directory: $releaseId"
        }
        Assert-McpWindowsExecutionNodeMaterializedRelease `
            -DistributionManifest $distribution `
            -ReleaseId $releaseId `
            -ReleaseRoot $targetRelease
        $targetVerification = Assert-McpWindowsExecutionNodeRelease `
            -ReleaseRoot $targetRelease `
            -ExpectedReleaseId $releaseId `
            -ExpectedCommit ([string]$sourceVerification.commit) `
            -AllowUnsignedDevelopment:$AllowUnsignedDevelopment `
            -VerifiedFileHashes $releaseHashes
        if ([string]$targetVerification.executionManifestSha256 -ne
            [string]$sourceVerification.executionManifestSha256) {
            throw 'Existing execution-node release does not match the signed candidate.'
        }
        Complete-McpStagePhase -Name 'existingTarget'
    }
    else {
        $stagingPath = Join-Path $releasesRoot (
            '.staging-{0}-{1}' -f $releaseId, [guid]::NewGuid().ToString('N')
        )
        # The updater's download folder is thrown away after staging: moving
        # its release is a rename of bytes already hashed above. Copying its
        # thousands of files took longer than the prepare timeout on Windows.
        $updaterDownload = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\', '/') +
            [IO.Path]::DirectorySeparatorChar + 'mcp-public-update-'
        $moveSource = $sourceRelease.StartsWith($updaterDownload, [StringComparison]::OrdinalIgnoreCase) -and
            [IO.Path]::GetPathRoot($sourceRelease) -eq [IO.Path]::GetPathRoot($stagingPath)
        if ($moveSource) {
            Move-McpWindowsExecutionNodeDirectoryWithRetry `
                -Source $sourceRelease `
                -Destination $stagingPath
            Complete-McpStagePhase -Name 'moveSource'
        }
        else {
            Copy-Item -LiteralPath $sourceRelease -Destination $stagingPath -Recurse
            Complete-McpStagePhase -Name 'copy'
            Assert-McpWindowsExecutionNodeMaterializedRelease `
                -DistributionManifest $distribution `
                -ReleaseId $releaseId `
                -ReleaseRoot $stagingPath
            Complete-McpStagePhase -Name 'copiedHashes'
        }
        $stagedVerification = Assert-McpWindowsExecutionNodeRelease `
            -ReleaseRoot $stagingPath `
            -ExpectedReleaseId $releaseId `
            -ExpectedCommit ([string]$sourceVerification.commit) `
            -AllowUnsignedDevelopment:$AllowUnsignedDevelopment `
            -VerifiedFileHashes $releaseHashes
        if ([string]$stagedVerification.executionManifestSha256 -ne
            [string]$sourceVerification.executionManifestSha256) {
            throw 'Materialized execution-node candidate changed during staging.'
        }
        Move-McpWindowsExecutionNodeDirectoryWithRetry `
            -Source $stagingPath `
            -Destination $targetRelease
        $stagingPath = $null
        Complete-McpStagePhase -Name 'move'
        # The move is a rename inside the releases folder: the bytes hashed
        # above are the ones now in place, so only the structure is rechecked.
        $finalVerification = Assert-McpWindowsExecutionNodeRelease `
            -ReleaseRoot $targetRelease `
            -ExpectedReleaseId $releaseId `
            -ExpectedCommit ([string]$sourceVerification.commit) `
            -AllowUnsignedDevelopment:$AllowUnsignedDevelopment `
            -VerifiedFileHashes $releaseHashes
        if ([string]$finalVerification.executionManifestSha256 -ne
            [string]$sourceVerification.executionManifestSha256) {
            throw 'Final execution-node candidate verification failed after materialization.'
        }
        Complete-McpStagePhase -Name 'finalCheck'
        $materialized = $true
    }

    $manifestSha256 = [string]$sourceVerification.executionManifestSha256
    if ($null -ne $state -and $null -ne $state.candidate -and
        [string]$state.candidate.releaseId -eq $releaseId -and
        [string]$state.candidate.manifestSha256 -eq $manifestSha256) {
        [pscustomobject]@{
            status = 'ready'
            releaseId = $releaseId
            candidatePrepared = $true
            alreadyPrepared = $true
            materialized = $materialized
            activeChanged = $false
            timingsMs = $timingsMs
        } | ConvertTo-Json -Compress
        return
    }

    $now = [DateTimeOffset]::UtcNow.ToString('O')
    $candidate = [ordered]@{
        releaseId = $releaseId
        manifestSha256 = $manifestSha256
        materializedAt = $now
    }
    $nextState = [ordered]@{
        version = 1
        active = if ($null -eq $state) { $null } else { $state.active }
        candidate = $candidate
        previous = if ($null -eq $state) { $null } else { $state.previous }
        updatedAt = $now
    }
    Write-McpWindowsExecutionNodeState -Path $statePath -Value $nextState
    Read-McpWindowsExecutionNodeState -Path $statePath | Out-Null

    [pscustomobject]@{
        status = 'ready'
        releaseId = $releaseId
        candidatePrepared = $true
        alreadyPrepared = $false
        materialized = $materialized
        activeChanged = $false
        timingsMs = $timingsMs
    } | ConvertTo-Json -Compress
}
finally {
    if ($lockStream) {
        $lockStream.Dispose()
    }
    if ($stagingPath -and (Test-Path -LiteralPath $stagingPath)) {
        Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction SilentlyContinue
    }
    Exit-McpWindowsExecutionNodeOperationMutex -Mutex $operationMutex
}
