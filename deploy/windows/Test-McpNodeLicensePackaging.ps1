Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-ReleaseFixtureHelper([string]$FileName, [string]$FunctionName) {
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $PSScriptRoot $FileName), [ref]$tokens, [ref]$errors)
    $definitions = @($ast.EndBlock.Statements | Where-Object {
        $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $FunctionName
    })
    if ($errors.Count -ne 0 -or $definitions.Count -ne 1) { throw "Invalid fixture helper: $FunctionName" }
    return $definitions[0].Body.GetScriptBlock()
}

function New-NoticeFixtureZip([string]$Path, [string[]]$Entries, [byte[]]$Bytes) {
    $zip = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $Entries) {
            $stream = $zip.CreateEntry($name).Open()
            try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
        }
    }
    finally { $zip.Dispose() }
}

function Assert-FixtureRejected([scriptblock]$Action, [string]$Message) {
    try { & $Action }
    catch {
        if ($_.Exception.Message -cne $Message) { throw }
        return
    }
    throw 'The Node LICENSE fixture was unexpectedly accepted.'
}

$actionsVersion = $env:ACTIONS_NODE_VERSION
if ($actionsVersion -cnotmatch '^v?26\.[0-9]+\.[0-9]+$' -or [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    throw 'Expected official Windows runner inputs are missing.'
}
$version = 'v' + $actionsVersion.TrimStart('v')
$resolve = Get-ReleaseFixtureHelper 'New-McpRelease.ps1' 'Get-McpActionsNodeLicense'
$verify = Get-ReleaseFixtureHelper 'New-McpPublicDistribution.ps1' 'Assert-McpPackedNodeLicense'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
$notice = & $resolve -NodeExecutable $node -NodeVersion $version -ActionsVersion $actionsVersion -ToolCache $env:RUNNER_TOOL_CACHE
$unknownVersion = 'v0.0.0'
Assert-FixtureRejected {
    & $resolve -NodeExecutable $node -NodeVersion $unknownVersion -ActionsVersion $unknownVersion -ToolCache $env:RUNNER_TOOL_CACHE
} "No verified LICENSE reference for selected Actions Node $unknownVersion."

$bytes = [IO.File]::ReadAllBytes($notice.path)
$sha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
if ($sha -cne $notice.sha256) { throw 'Node LICENSE bytes changed after the verified toolcache lookup.' }

$root = Join-Path $env:RUNNER_TEMP ('mcp-node-license-ci-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
    $entry = 'releases/fixture/runtime/node/LICENSE'
    $good = Join-Path $root 'good.zip'
    $missing = Join-Path $root 'missing.zip'
    $wrong = Join-Path $root 'wrong.zip'
    $alias = Join-Path $root 'alias.zip'
    $altered = [byte[]]$bytes.Clone()
    $altered[0] = $altered[0] -bxor 1
    New-NoticeFixtureZip $good @($entry) $bytes
    New-NoticeFixtureZip $missing @('README.txt') $bytes
    New-NoticeFixtureZip $wrong @($entry) $altered
    New-NoticeFixtureZip $alias @($entry, $entry.ToLowerInvariant().Replace('/', '\')) $bytes
    $badEntry = 'The public ZIP does not contain one bounded canonical Node LICENSE entry.'
    & $verify -ArchivePath $good -ReleaseId 'fixture' -ExpectedSha256 $sha
    Assert-FixtureRejected { & $verify -ArchivePath $missing -ReleaseId 'fixture' -ExpectedSha256 $sha } $badEntry
    Assert-FixtureRejected { & $verify -ArchivePath $wrong -ReleaseId 'fixture' -ExpectedSha256 $sha } 'The packed Node LICENSE does not match the immutable manifest.'
    Assert-FixtureRejected { & $verify -ArchivePath $alias -ReleaseId 'fixture' -ExpectedSha256 $sha } $badEntry
    Write-Output ('MCP_NODE_LICENSE_CI ' + ([ordered]@{
        version = $version; bytes = $bytes.Length; sha256 = $sha
        syntheticZipCases = 'included,missing,altered,alias'; unknownVersionRejected = $true
    } | ConvertTo-Json -Compress))
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
