# Isolated health-gate regression: no real process, network or service effects.
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$tokens=$null
$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'Invoke-McpAccessStackCutoverBroker.ps1'),[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'Broker parse failed.' }
foreach ($name in @('Optional','Wait-Candidate','Wait-Selected','Confirm-ContractReceipt','Promote-Contract','Rollback-Contract')) {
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
# Parse the two shipped clients, using only in-memory stubs for transport and health.
$windowsAst=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '../windows/Invoke-McpAccessStackCutoverBroker.ps1'),[ref]$tokens,[ref]$errors)
if ($errors.Count -ne 0) { throw 'Windows broker parse failed.' }
foreach ($name in @('Confirm-McpEdgeContractReceipt','Complete-McpEdgeContractPromotion','Complete-McpEdgeContractRollback')) {
  $fn=$windowsAst.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
  . ([scriptblock]::Create($fn.Extent.Text))
}
$requestId='99999999-9999-4999-8999-999999999999'
$requestGuid=[guid]$requestId
function Get-Content([string]$LiteralPath,[switch]$Raw) { return 'fixture' }
function Get-McpEdgeHealthSnapshot($EdgeBaseUrl) { return Health $EdgeBaseUrl }
function Get-McpOptionalPropertyValue($InputObject,$Name) { return Optional $InputObject $Name }
function Invoke-RestMethod($Uri,$Method,$Headers,$ContentType,$Body,$TimeoutSec,$ErrorAction) {
  $payload=$Body | ConvertFrom-Json
  if ($payload.operationId -cne $requestId) { throw 'Unexpected operation.' }
  if ($null -eq $payload.PSObject.Properties['reconcile']) {
    $script:submits++
    throw 'Reply lost after commit.'
  }
  if ($payload.reconcile -ne $true) { throw 'Expected a read-only receipt query.' }
  $script:queries++
  $responseId=if($script:wrongId){'different'}else{$requestId}
  $status=if($Uri.EndsWith('/promote')){'already-promoted'}else{'already-rolled-back'}
  return [pscustomobject]@{operationId=$responseId;status=$status}
}
foreach ($client in @('Linux','Windows')) {
  foreach ($phase in @('selected','candidate')) {
    $script:mode=$phase
    $script:submits=0
    $script:queries=0
    $script:wrongId=$false
    $promoting=$script:mode -eq 'selected'
    $action=if ($client -eq 'Linux') {
      if ($promoting) {'Promote-Contract'} else {'Rollback-Contract'}
    } else {
      if ($promoting) {'Complete-McpEdgeContractPromotion'} else {'Complete-McpEdgeContractRollback'}
    }
    $from=if ($promoting) {'old'} else {'new'}
    $to=if ($promoting) {'new'} else {'old'}
    $reconciled = & $action 'https://fixture.invalid' 'fixture' $from $to 5
    if ($reconciled.status -ne 'reconciled' -or $script:submits -ne 1 -or $script:queries -ne 1) { throw "Ambiguous $action repeated or unconfirmed." }
  }
}
$script:mode='selected'
$script:wrongId=$true
try {
  $null=Promote-Contract 'https://fixture.invalid' 'fixture' 'old' 'new' 0
  throw 'A different receipt was accepted.'
} catch { if ($_.Exception.Message -notmatch 'Contract promotion did not reconcile') { throw } }
Write-Output 'MCP V3 cutover health gate contracts passed.'
