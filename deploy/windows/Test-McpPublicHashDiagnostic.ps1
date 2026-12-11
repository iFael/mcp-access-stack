[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PublicDistribution.Common.ps1')

$expected = (Get-FileHash -LiteralPath $PSCommandPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ((Get-McpPublicSha256 -Path $PSCommandPath -Phase release) -cne $expected) {
    throw 'Hash diagnostic changed a successful SHA-256 result.'
}

# Inject errors only in a test scope; do not modify ACLs or security settings.
& {
    $attempts = [Collections.Generic.List[string]]::new()
    $simulated = [UnauthorizedAccessException]::new('test access denial')
    function Get-FileHash {
        [CmdletBinding()]
        param([string]$LiteralPath, [string]$Algorithm)
        $attempts.Add($LiteralPath)
        throw $simulated
    }
    foreach ($case in @(
        @{ exception = [UnauthorizedAccessException]::new('test access denial'); code = 'HASH_READ_ACCESS_DENIED'; phase = 'distribution' },
        @{ exception = [IO.IOException]::new('test read error'); code = 'HASH_READ_FAILED'; phase = 'archive' }
    )) {
        $simulated = $case.exception
        $attempts.Clear()
        $rejected = $false
        try { Get-McpPublicSha256 -Path 'fixture' -Phase $case.phase | Out-Null }
        catch {
            $rejected = $_.Exception.Message -eq "MCP_HASH_DIAGNOSTIC code=$($case.code) phase=$($case.phase)"
        }
        if (-not $rejected -or $attempts.Count -ne 1) {
            throw 'A failed hash must be classified and rejected without retry.'
        }
    }
}
Write-Output 'Public SHA-256 diagnostic contract passed.'
