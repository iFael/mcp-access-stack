# Isolated health-gate regression: no real process, network or service effects.
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$tokens=$null
$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'Invoke-McpAccessStackCutoverBroker.ps1'),[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'Broker parse failed.' }
foreach ($name in @('Optional','Wait-Candidate','Wait-Selected')) {
  $fn=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
  . ([scriptblock]::Create($fn.Extent.Text))
}
function Start-Sleep { param([int]$Milliseconds) }
$script:process=[pscustomobject]@{HasExited=$false}
$script:polls=0
$script:mode='candidate'
function Health($Base) {
  $script:polls++
  $ready=$script:polls -ge 3
  if ($script:mode -eq 'exit') {
    $script:process.HasExited=$true
    $ready=$true
  }
  $revision=if($script:mode -eq 'mismatch'){'wrong'}else{'new'}
  if ($script:mode -eq 'selected') {
    return [pscustomobject]@{connectorReady=$ready;executionPlaneReady=$ready;contractCompatible=$ready;activeContractRevision='new';candidateContractRevision=$null;runtime=[pscustomobject]@{connectorInstanceId='new-instance';catalogContractRevision=$revision}}
  }
  return [pscustomobject]@{candidateConnectorReady=$ready;activeContractRevision='old';candidateContractRevision='new';candidateRuntime=[pscustomobject]@{connectorInstanceId='new-instance';catalogContractRevision=$revision}}
}
$result=Wait-Candidate 'https://fixture.invalid' 'old' 'new' 'old-instance' 120 -ConnectorProcess $script:process
if ($script:polls -ne 3 -or $result.connectorInstanceId -ne 'new-instance') { throw 'Delayed candidate health was not reconciled.' }
$script:mode='selected'
$script:polls=0
$result=Wait-Selected 'https://fixture.invalid' 'new' @('old-instance') 120 -ConnectorProcess $script:process
if ($script:polls -ne 3 -or $result.connectorInstanceId -ne 'new-instance') { throw 'Delayed selected health was not reconciled.' }
$script:mode='exit'
$script:polls=0
try {
  $null=Wait-Candidate 'https://fixture.invalid' 'old' 'new' 'old-instance' 120 -ConnectorProcess $script:process
  throw 'An exited handover was accepted.'
} catch { if ($_.Exception.Message -notmatch 'Handover connector exited before readiness') { throw } }
$script:process.HasExited=$false
$script:mode='mismatch'
$script:polls=3
try {
  $null=Wait-Candidate 'https://fixture.invalid' 'old' 'new' 'old-instance' 0 -ConnectorProcess $script:process
  throw 'A mismatched candidate catalog was accepted.'
} catch { if ($_.Exception.Message -notmatch 'Candidate health gate failed') { throw } }
Write-Output 'MCP V3 cutover health gate contracts passed.'
