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
$epoch='77777777-7777-4777-8777-777777777777'
function Get-Content([string]$LiteralPath,[switch]$Raw) { return 'fixture' }
function Get-McpEdgeHealthSnapshot($EdgeBaseUrl) { return Health $EdgeBaseUrl }
function Get-McpOptionalPropertyValue($InputObject,$Name) { return Optional $InputObject $Name }
function Invoke-RestMethod($Uri,$Method,$Headers,$ContentType,$Body,$TimeoutSec,$ErrorAction) {
  $payload=$Body | ConvertFrom-Json
  if ($payload.operationId -cne $requestId) { throw 'Unexpected operation.' }
  if ($Uri.EndsWith('/promote') -and $payload.expectedCandidateEpoch -cne $epoch) { throw 'Unexpected candidate epoch.' }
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
    $parameters = @{}
    if ($promoting) { $parameters.ExpectedCandidateEpoch=$epoch }
    $reconciled = & $action 'https://fixture.invalid' 'fixture' $from $to 5 @parameters
    if ($reconciled.status -ne 'reconciled' -or $script:submits -ne 1 -or $script:queries -ne 1) { throw "Ambiguous $action repeated or unconfirmed." }
  }
}
$script:mode='selected'
$script:wrongId=$true
try {
  $null=Promote-Contract 'https://fixture.invalid' 'fixture' 'old' 'new' 0 -ExpectedCandidateEpoch $epoch
  throw 'A different receipt was accepted.'
} catch { if ($_.Exception.Message -notmatch 'Contract promotion did not reconcile') { throw } }
# Execute only the promotion decision and its recovery guard, never the service code.
$promotionGate=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and
  $node.Clauses[0].Item1.Extent.Text -eq '$promotionRequired' -and $node.Extent.Text.Contains('$promotion=Promote-Contract')},$true)
$recoveryGate=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and
  $node.Clauses[0].Item1.Extent.Text -eq '$contractPromotionAttempted'},$true)
if (!$promotionGate -or !$recoveryGate) { throw 'Missing promotion recovery guards.' }
function Promote-Contract { throw 'Lost acknowledgement and inconclusive health.' }
function Start-Connector { return 'fixture' }
function Rollback-Contract { $script:rollbacks++; throw 'Rollback status unknown.' }
$promotionRequired=$true
$contractPromotionAttempted=$false
$edgeBaseUrl='https://fixture.invalid'
$connectorTokenFile='fixture'
$activeRevision='old'
$candidateRevision='new'
$candidateEpoch=$epoch
$previousReleaseRoot=$runRoot=$PSScriptRoot
$retainHandover=$retainRollback=$false
$script:rollbacks=0
$rollback=$null
$recoveryErrors=[Collections.Generic.List[string]]::new()
try {
  . ([scriptblock]::Create($promotionGate.Extent.Text))
} catch {
  if ($_.Exception.Message -ne 'Lost acknowledgement and inconclusive health.') { throw }
  . ([scriptblock]::Create($recoveryGate.Extent.Text))
}
if ($script:rollbacks -ne 1 -or !$retainHandover -or !$retainRollback) { throw 'Unconfirmed cutover discarded a connector.' }
# Rechecking the persistent service cannot clear an unresolved rollback hold.
$persistentGate=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and
  $node.Clauses[0].Item1.Extent.Text -eq '$localCommitted' -and $node.Extent.Text.Contains('Restart-PersistentService')},$true)
if (!$persistentGate) { throw 'Missing recovery after local commit.' }
function Restart-PersistentService { $script:restartChecks++ }
function Stop-Connector { $script:stops++ }
function Wait-Selected { $script:healthChecks++ }
$localCommitted=$persistentServiceWasActive=$true
$edgeTaskName=$previousId=$handoverId=$handover='fixture'
$rollbackId=$null
$script:stops=$script:restartChecks=$script:healthChecks=0
. ([scriptblock]::Create($persistentGate.Extent.Text))
if ($script:stops -ne 0 -or $script:restartChecks -ne 1 -or $script:healthChecks -ne 1 -or !$rollback -or !$handover) {
  throw 'Persistent recovery discarded a retained connector.'
}
$retainRollback=$retainHandover=$false
. ([scriptblock]::Create($persistentGate.Extent.Text))
if ($script:stops -ne 2 -or $null -ne $rollback -or $null -ne $handover) { throw 'Confirmed recovery did not clean up both connectors.' }
Write-Output 'MCP V3 cutover health gate contracts passed.'
