[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')]
    [string]$ReleaseId,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-f0-9]{40}$')]
    [string]$SourceCommit,

    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory,

    [ValidateRange(0, 9223372036854775807)]
    [long]$BuildRunId = 0,

    [ValidatePattern('^v?26\.[0-9]+\.[0-9]+$')]
    [string]$ActionsNodeVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    throw 'Immutable Windows release can only be built on Windows.'
}

$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$output = [IO.Path]::GetFullPath($OutputDirectory)
$outputParent = Split-Path -Parent $output
$staging = Join-Path $outputParent ('.staging-' + $ReleaseId + '-' + [guid]::NewGuid().ToString('N'))

if (Test-Path -LiteralPath $output) {
    throw "Immutable release already exists: $output"
}
New-Item -ItemType Directory -Force -Path $outputParent | Out-Null

$head = @(& git -C $root rev-parse --verify 'HEAD^{commit}')
if ($LASTEXITCODE -ne 0 -or $head.Count -ne 1 -or [string]$head[0] -ne $SourceCommit) {
    throw 'Current Git HEAD does not match SourceCommit.'
}
$status = @(& git -C $root status --porcelain -- .)
if ($LASTEXITCODE -ne 0) {
    throw 'Unable to inspect Git status for immutable release input.'
}
if ($status.Count -gt 0) {
    throw 'Immutable release requires a clean source checkout.'
}

function Get-McpActionsNodeLicense {
    param(
        [string]$NodeExecutable,
        [string]$NodeVersion,
        [string]$ActionsVersion,
        [string]$ToolCache,
        [hashtable]$KnownLicenses = @{
            # nodejs/node v26.15.1 LICENSE, Git blob 5987b4664195746b91e21677f5b68defebab86fc.
            # The second pin is exactly the same upstream text with CRLF line endings.
            'v26.15.1' = @{
                '1566d3e45ef9276ddbf693d9eb7e4fa60d25261c13f9feebb800158294d88cc8' = 156381
                '3beb78cf1cf99561e707dca09955f16a08daa91fa38a4f13860dd04311f75042' = 159304
            }
        }
    )

    if ([string]::IsNullOrWhiteSpace($ToolCache) -or ('v' + $ActionsVersion.TrimStart('v')) -cne $NodeVersion) {
        throw 'Selected Actions Node version or tool cache does not match the active runtime.'
    }
    if (-not $KnownLicenses.ContainsKey($NodeVersion)) {
        throw "No verified LICENSE reference for selected Actions Node $NodeVersion."
    }
    $cacheNode = [IO.Path]::GetFullPath((Join-Path $ToolCache "node\$($NodeVersion.Substring(1))\x64\node.exe"))
    if (-not [string]::Equals($cacheNode, $NodeExecutable, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The active Node executable is not in the selected Actions Node installation.'
    }
    $license = Get-Item -LiteralPath (Join-Path (Split-Path -Parent $cacheNode) 'LICENSE') -ErrorAction Stop
    if ($license.PSIsContainer -or ($license.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
        $license.Length -le 0 -or $license.Length -gt 512KB) {
        throw 'The selected Actions Node installation has no bounded regular LICENSE file.'
    }
    $sha = (Get-FileHash -LiteralPath $license.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $known = $KnownLicenses[$NodeVersion]
    if (-not $known.ContainsKey($sha) -or $known[$sha] -ne $license.Length) {
        throw "LICENSE bytes do not match the verified reference for Actions Node $NodeVersion."
    }
    return [pscustomobject]@{ path = $license.FullName; sha256 = $sha }
}

$nodeCommand = Get-Command node.exe -ErrorAction Stop
$npmCommand = Get-Command npm.cmd -ErrorAction Stop
$nodeExecutable = [IO.Path]::GetFullPath([string]$nodeCommand.Source)
$npmExecutable = [IO.Path]::GetFullPath([string]$npmCommand.Source)
$nodeVersionOutput = @(& $nodeExecutable --version)
if ($LASTEXITCODE -ne 0 -or $nodeVersionOutput.Count -ne 1) {
    throw 'Unable to resolve the active Node.js version.'
}
$nodeVersion = ([string]$nodeVersionOutput[0]).Trim()
if ($nodeVersion -notmatch '^v26\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
    throw "Immutable release requires Node.js 26.x. Observed: $nodeVersion"
}

$nodeLicense = $null
if ($PSBoundParameters.ContainsKey('ActionsNodeVersion')) {
    $nodeLicense = Get-McpActionsNodeLicense -NodeExecutable $nodeExecutable -NodeVersion $nodeVersion `
        -ActionsVersion $ActionsNodeVersion -ToolCache $env:RUNNER_TOOL_CACHE
}

$workspacePaths = @(
    'services/browser-worker',
    'services/workspace-agent',
    'services/mcp-gateway',
    'packages/mcp-core',
    'packages/edge-protocol',
    'packages/update-control-contract'
)
foreach ($workspacePath in $workspacePaths) {
    $workspaceRoot = Join-Path $root $workspacePath
    if (-not (Test-Path -LiteralPath (Join-Path $workspaceRoot 'package.json') -PathType Leaf)) {
        throw "Runtime workspace package.json is missing: $workspacePath"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $workspaceRoot 'dist') -PathType Container)) {
        throw "Runtime workspace build output is missing: $workspacePath/dist"
    }
}

function Copy-WorkspaceRuntime {
    param([Parameter(Mandatory = $true)][string]$WorkspacePath)

    $source = Join-Path $root $WorkspacePath
    $target = Join-Path $staging $WorkspacePath
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Copy-Item -LiteralPath (Join-Path $source 'package.json') -Destination $target
    Copy-Item -LiteralPath (Join-Path $source 'dist') -Destination $target -Recurse
}

function Get-WorkspaceModulePath {
    param([Parameter(Mandatory = $true)][string]$PackageName)

    if ($PackageName -notmatch '^(@[A-Za-z0-9._-]+/)?[A-Za-z0-9._-]+$') {
        throw "Runtime workspace package name is unsafe: $PackageName"
    }
    $segments = @($PackageName -split '/')
    if ($segments.Count -eq 2) {
        return Join-Path (Join-Path (Join-Path $staging 'node_modules') $segments[0]) $segments[1]
    }
    return Join-Path (Join-Path $staging 'node_modules') $segments[0]
}

function Materialize-WorkspaceModules {
    $selected = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($workspacePath in $workspacePaths) {
        [void]$selected.Add($workspacePath.Replace('\', '/'))
        $workspaceRoot = Join-Path $staging $workspacePath
        $package = Get-Content -LiteralPath (Join-Path $workspaceRoot 'package.json') -Raw | ConvertFrom-Json
        $modulePath = Get-WorkspaceModulePath -PackageName ([string]$package.name)
        if (Test-Path -LiteralPath $modulePath) {
            Remove-Item -LiteralPath $modulePath -Recurse -Force
        }
        New-Item -ItemType Directory -Force -Path $modulePath | Out-Null
        Copy-Item -LiteralPath (Join-Path $workspaceRoot 'package.json') -Destination (Join-Path $modulePath 'package.json')
        Copy-Item -LiteralPath (Join-Path $workspaceRoot 'dist') -Destination $modulePath -Recurse
    }

    $lockPath = Join-Path $staging 'package-lock.json'
    $lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json -AsHashtable
    if (-not $lock.ContainsKey('packages')) {
        throw 'Immutable release package-lock.json does not contain a packages map.'
    }
    foreach ($record in $lock.packages.GetEnumerator()) {
        $entry = $record.Value
        if ($null -eq $entry -or -not $entry.ContainsKey('link') -or $entry['link'] -ne $true) {
            continue
        }
        $moduleRelative = ([string]$record.Key).Replace('/', '\')
        if (-not $moduleRelative.StartsWith('node_modules\', [StringComparison]::OrdinalIgnoreCase)) {
            continue
        }
        $workspaceRelative = ([string]$entry.resolved).Replace('\', '/').Trim('/')
        if ($selected.Contains($workspaceRelative)) {
            continue
        }
        $modulePath = [IO.Path]::GetFullPath((Join-Path $staging $moduleRelative))
        if (Test-Path -LiteralPath $modulePath) {
            $item = Get-Item -LiteralPath $modulePath -Force
            if ([string]::IsNullOrWhiteSpace([string]$item.LinkType)) {
                throw "Unexpected physical unselected workspace module: $($record.Key)"
            }
            Remove-Item -LiteralPath $modulePath -Force
        }
    }

    $residualLinks = @(
        Get-ChildItem -LiteralPath (Join-Path $staging 'node_modules') -Recurse -Force -ErrorAction SilentlyContinue |
            Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_.LinkType) }
    )
    if ($residualLinks.Count -gt 0) {
        throw "Immutable release node_modules contains a residual filesystem link: $($residualLinks[0].FullName)"
    }
}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Content
    )
    [IO.File]::WriteAllText([IO.Path]::GetFullPath($Path), $Content, [Text.UTF8Encoding]::new($false))
}

function Install-VerifiedZipArchive {
    param(
        [Parameter(Mandatory = $true)][string]$Uri,
        [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{64}$')][string]$Sha256,
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $archive = Join-Path $staging (".download-" + [guid]::NewGuid().ToString('N') + ".zip")
    try {
        Invoke-WebRequest -Uri $Uri -OutFile $archive -UseBasicParsing
        $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $Sha256) {
            throw "$Label failed SHA-256 verification."
        }
        New-Item -ItemType Directory -Force -Path $Destination | Out-Null
        Expand-Archive -LiteralPath $archive -DestinationPath $Destination -Force
    }
    finally {
        Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue
    }
}
try {
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'package.json') -Destination $staging
    Copy-Item -LiteralPath (Join-Path $root 'package-lock.json') -Destination $staging
    foreach ($workspacePath in $workspacePaths) {
        Copy-WorkspaceRuntime -WorkspacePath $workspacePath
    }

    Push-Location $staging
    try {
        $null = & $npmExecutable ci --omit=dev --ignore-scripts --workspaces --include-workspace-root
        if ($LASTEXITCODE -ne 0) {
            throw 'Production dependency installation failed for immutable release.'
        }
    }
    finally {
        Pop-Location
    }

    Materialize-WorkspaceModules

    $nodeRuntimeRoot = Join-Path $staging 'runtime\node'
    New-Item -ItemType Directory -Force -Path $nodeRuntimeRoot | Out-Null
    $bundledNode = Join-Path $nodeRuntimeRoot 'node.exe'
    Copy-Item -LiteralPath $nodeExecutable -Destination $bundledNode
    $bundledVersion = @(& $bundledNode --version)
    if ($LASTEXITCODE -ne 0 -or $bundledVersion.Count -ne 1 -or [string]$bundledVersion[0] -ne $nodeVersion) {
        throw 'Bundled Node.js runtime failed version verification.'
    }

    if ($null -ne $nodeLicense) {
        $bundledLicense = Join-Path $nodeRuntimeRoot 'LICENSE'
        [IO.File]::Copy($nodeLicense.path, $bundledLicense, $false)
        if ((Get-FileHash -LiteralPath $bundledLicense -Algorithm SHA256).Hash.ToLowerInvariant() -cne $nodeLicense.sha256) {
            throw 'The bundled Node LICENSE differs from the verified Actions installation.'
        }
    }

    # Import the real Companion release path, not just its manifest: this catches
    # workspace packages omitted by npm workspace-link removal before publication.
    Push-Location $staging
    try {
        & $bundledNode --input-type=module -e 'await import("./node_modules/@vs-code-gpt/local-agent/dist/release/oracle-control-caller.js");'
        if ($LASTEXITCODE -ne 0) {
            throw 'Immutable Windows release cannot load its Oracle runtime dependencies.'
        }
    }
    finally {
        Pop-Location
    }

    $validationConfigSource = Join-Path $root 'config\validation'
    $validationConfigTarget = Join-Path $staging 'config\validation'
    if (-not (Test-Path -LiteralPath (Join-Path $validationConfigSource 'ast-grep\sgconfig.yml') -PathType Leaf)) {
        throw 'Validation configuration is missing from the release source.'
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $validationConfigTarget) | Out-Null
    Copy-Item -LiteralPath $validationConfigSource -Destination $validationConfigTarget -Recurse

    if (-not [Environment]::Is64BitOperatingSystem) {
        throw 'MCP V3 Windows local runtime requires a 64-bit operating system.'
    }

    $gitleaksRoot = Join-Path $staging '.runtime-tools\gitleaks\8.30.1'
    Install-VerifiedZipArchive `
        -Uri 'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_windows_x64.zip' `
        -Sha256 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e' `
        -Destination $gitleaksRoot `
        -Label 'Gitleaks 8.30.1'
    $gitleaksExecutable = Join-Path $gitleaksRoot 'gitleaks.exe'
    if (-not (Test-Path -LiteralPath $gitleaksExecutable -PathType Leaf)) {
        throw 'Verified Gitleaks archive did not contain gitleaks.exe.'
    }
    $gitleaksVersion = @(& $gitleaksExecutable version)
    if ($LASTEXITCODE -ne 0 -or (($gitleaksVersion | Out-String) -notmatch '8\.30\.1')) {
        throw 'Bundled Gitleaks failed version verification.'
    }

    $gitRoot = Join-Path $staging 'runtime\git'
    Install-VerifiedZipArchive `
        -Uri 'https://github.com/git-for-windows/git/releases/download/v2.55.0.windows.3/MinGit-2.55.0.3-64-bit.zip' `
        -Sha256 'f48e2d2dc74a24454adc6d8fd0ac25bf9c2386f19cfb06202b9465aaad4f9f05' `
        -Destination $gitRoot `
        -Label 'MinGit 2.55.0.3'
    $gitExecutable = Join-Path $gitRoot 'cmd\git.exe'
    if (-not (Test-Path -LiteralPath $gitExecutable -PathType Leaf)) {
        throw 'Verified MinGit archive did not contain cmd\git.exe.'
    }
    $gitVersion = @(& $gitExecutable --version)
    if ($LASTEXITCODE -ne 0 -or (($gitVersion | Out-String) -notmatch 'git version 2\.55\.0\.windows\.3')) {
        throw 'Bundled MinGit failed version verification.'
    }
    $fileHashes = @(
        Get-ChildItem -LiteralPath $staging -Recurse -File |
            Where-Object {
                $_.FullName -notmatch '[\\/]node_modules[\\/]' -and
                $_.Name -ne 'manifest.json'
            } |
            Sort-Object FullName |
            ForEach-Object {
                [ordered]@{
                    path = $_.FullName.Substring($staging.Length).TrimStart('\', '/').Replace('\', '/')
                    sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                }
            }
    )

    $now = [DateTimeOffset]::UtcNow.ToString('O')
    $manifest = [ordered]@{
        schemaVersion = 2
        releaseId = $ReleaseId
        version = $ReleaseId
        commit = $SourceCommit
        builtAt = $now
        nodeVersion = $nodeVersion
        testsPassed = ($BuildRunId -gt 0)
        dirty = $false
        validation = if ($BuildRunId -gt 0) {
            [ordered]@{
                mode = 'github-actions'
                runId = $BuildRunId
                verifiedAt = $now
            }
        }
        else {
            [ordered]@{
                mode = 'local-build-only'
                verifiedAt = $now
            }
        }
        source = 'clean-git-checkout'
        fileHashes = $fileHashes
    }
    Write-Utf8NoBom -Path (Join-Path $staging 'manifest.json') -Content (($manifest | ConvertTo-Json -Depth 32) + [Environment]::NewLine)

    [IO.Directory]::Move($staging, $output)
    $staging = $null

    [pscustomobject]@{
        status = 'created'
        releaseId = $ReleaseId
        commit = $SourceCommit
        nodeVersion = $nodeVersion
        testsPassed = [bool]$manifest.testsPassed
        output = $output
    } | ConvertTo-Json -Compress
}
finally {
    if ($staging -and (Test-Path -LiteralPath $staging)) {
        Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
}
