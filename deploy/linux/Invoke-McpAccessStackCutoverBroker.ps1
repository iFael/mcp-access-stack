param(
  [Parameter(Mandatory=$true)][string]$RequestPath,
  [Parameter(Mandatory=$true)][string]$ResultPath
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$brokerClock=[Diagnostics.Stopwatch]::StartNew()

function Optional($o,[string]$n) {
  if ($null -eq $o) { return $null }
  $p=$o.PSObject.Properties[$n]
  if ($null -eq $p) { return $null }
  return $p.Value
}
function Write-JsonAtomic([string]$Path,[object]$Value) {
  $dir=Split-Path -Parent $Path
  if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp=$Path+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
  [IO.File]::WriteAllText($tmp,(($Value|ConvertTo-Json -Depth 20)+[Environment]::NewLine),[Text.UTF8Encoding]::new($false))
  [IO.File]::Move($tmp,$Path,$true)
}
function Write-TextAtomic([string]$Path,[string]$Value) {
  $dir=Split-Path -Parent $Path
  if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp=$Path+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
  [IO.File]::WriteAllText($tmp,$Value,[Text.UTF8Encoding]::new($false))
  [IO.File]::Move($tmp,$Path,$true)
}
function Health([string]$Base,[int]$Attempts=1) {
  for ($attempt=1; $attempt -le $Attempts; $attempt++) {
    try {
      return (Invoke-RestMethod -Uri ($Base.TrimEnd('/')+'/health') -Method Get -TimeoutSec 5 -ErrorAction Stop)
    } catch {
      if ($attempt -eq $Attempts) { throw }
      Start-Sleep -Milliseconds (500*$attempt)
    }
  }
}
function Wait-Selected([string]$Base,[string]$Revision,[string[]]$Excluded=@(),[int]$Timeout=30,$ConnectorProcess=$null) {
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds($Timeout)
  $expectedRevision=$Revision.Trim()
  $last='no health response'
  do {
    if ($null -ne $ConnectorProcess -and $ConnectorProcess.HasExited) { throw 'Handover connector exited before readiness.' }
    try {
      $h=Health $Base
      $r=Optional $h 'runtime'
      $id=([string](Optional $r 'connectorInstanceId')).Trim()
      $catalog=([string](Optional $r 'catalogContractRevision')).Trim()
      $active=([string](Optional $h 'activeContractRevision')).Trim()
      $candidate=([string](Optional $h 'candidateContractRevision')).Trim()
      $ready=(Optional $h 'connectorReady') -eq $true
      $execution=(Optional $h 'executionPlaneReady') -eq $true
      $compatible=(Optional $h 'contractCompatible') -eq $true
      $isExcluded=$Excluded -contains $id
      $idPresent=-not [string]::IsNullOrWhiteSpace($id)
      $catalogMatch=[StringComparer]::Ordinal.Equals($catalog,$expectedRevision)
      $activeMatch=[StringComparer]::Ordinal.Equals($active,$expectedRevision)
      $candidateEmpty=[string]::IsNullOrWhiteSpace($candidate)
      $matches=$ready -and $execution -and $compatible -and -not $isExcluded -and $idPresent -and $catalogMatch -and $activeMatch -and $candidateEmpty
      if ($matches -and ($null -eq $ConnectorProcess -or -not $ConnectorProcess.HasExited)) {
        return [pscustomobject]@{connectorInstanceId=$id;catalogContractRevision=$catalog;activeContractRevision=$active;executionPlaneReady=$execution;connectorReady=$ready;contractCompatible=$compatible}
      }
      $last="execution=$execution ready=$ready compatible=$compatible expected=$expectedRevision active=$active activeMatch=$activeMatch candidate=$candidate candidateEmpty=$candidateEmpty catalog=$catalog catalogMatch=$catalogMatch id=$id idPresent=$idPresent excluded=$isExcluded"
    } catch { $last=$_.Exception.Message }
    if ($null -ne $ConnectorProcess -and $ConnectorProcess.HasExited) { throw 'Handover connector exited before readiness.' }
    Start-Sleep -Milliseconds 500
  } while ([DateTimeOffset]::UtcNow -lt $deadline)
  throw "Selected health gate failed. Last observation: $last"
}
function Wait-Candidate([string]$Base,[string]$Active,[string]$Candidate,[string]$Previous,[int]$Timeout=30,$ConnectorProcess=$null) {
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds($Timeout)
  $last='no candidate health response'
  do {
    if ($null -ne $ConnectorProcess -and $ConnectorProcess.HasExited) { throw 'Handover connector exited before readiness.' }
    try {
      $h=Health $Base
      $r=Optional $h 'candidateRuntime'
      $id=[string](Optional $r 'connectorInstanceId')
      $catalog=[string](Optional $r 'catalogContractRevision')
      $candidateReady=[bool](Optional $h 'candidateConnectorReady')
      $active=[string](Optional $h 'activeContractRevision')
      $candidate=[string](Optional $h 'candidateContractRevision')
      if ($candidateReady -and -not [string]::IsNullOrWhiteSpace($id) -and $id -ne $Previous -and $active -eq $Active -and $candidate -eq $Candidate -and $catalog -eq $Candidate -and ($null -eq $ConnectorProcess -or -not $ConnectorProcess.HasExited)) {
        return [pscustomobject]@{connectorInstanceId=$id;catalogContractRevision=$catalog;activeContractRevision=$active;candidateContractRevision=$candidate}
      }
      $last="ready=$candidateReady active=$active candidate=$candidate catalog=$catalog id=$id"
    } catch { $last=$_.Exception.Message }
    if ($null -ne $ConnectorProcess -and $ConnectorProcess.HasExited) { throw 'Handover connector exited before readiness.' }
    Start-Sleep -Milliseconds 500
  } while ([DateTimeOffset]::UtcNow -lt $deadline)
  throw "Candidate health gate failed. Last observation: $last"
}
function Confirm-ContractReceipt([string]$Url,[string]$Token,[string]$Body,[string]$Expected) {
  $query=$Body | ConvertFrom-Json
  $query | Add-Member -NotePropertyName reconcile -NotePropertyValue $true
  $reply=Invoke-RestMethod -Uri $Url -Method Post -Headers @{Authorization="Bearer $Token"} -ContentType 'application/json' -Body ($query|ConvertTo-Json -Compress) -TimeoutSec 5 -ErrorAction Stop
  if ($reply.operationId -cne $query.operationId -or $reply.status -cne $Expected) { throw 'Cutover receipt mismatch.' }
}
function Promote-Contract([string]$Base,[string]$TokenFile,[string]$Active,[string]$Candidate,[int]$Timeout=30,[string]$ExpectedCandidateEpoch='') {
  $token=(Get-Content -LiteralPath $TokenFile -Raw).Trim()
  if ([string]::IsNullOrWhiteSpace($token)) { throw 'Contract promotion token is empty.' }
  $payload=@{operationId=$requestId;expectedActiveContractRevision=$Active;expectedCandidateContractRevision=$Candidate}
  if ($ExpectedCandidateEpoch) { $payload.expectedCandidateEpoch=$ExpectedCandidateEpoch }
  $body=$payload|ConvertTo-Json -Compress
  $url=$Base.TrimEnd('/')+'/_internal/contract-rollout/promote'
  $requestError=$null
  try { Invoke-RestMethod -Uri $url -Method Post -Headers @{Authorization="Bearer $token"} -ContentType 'application/json' -Body $body -TimeoutSec 5 -ErrorAction Stop | Out-Null } catch { $requestError=$_.Exception.Message }
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds($Timeout)
  do {
    try {
      $h=Health $Base
      $a=[string](Optional $h 'activeContractRevision')
      $c=[string](Optional $h 'candidateContractRevision')
      if ($a -eq $Candidate -and [string]::IsNullOrWhiteSpace($c)) {
        if ($null -ne $requestError) { Confirm-ContractReceipt $url $token $body 'already-promoted' }
        return [pscustomobject]@{status=if($null-eq$requestError){'promoted'}else{'reconciled'};activeContractRevision=$a;requestError=$requestError} }
    } catch {}
    Start-Sleep -Milliseconds 500
  } while ([DateTimeOffset]::UtcNow -lt $deadline)
  throw "Contract promotion did not reconcile. Initial request error: $requestError"
}
function Rollback-Contract([string]$Base,[string]$TokenFile,[string]$Active,[string]$Previous,[int]$Timeout=45) {
  $token=(Get-Content -LiteralPath $TokenFile -Raw).Trim()
  if ([string]::IsNullOrWhiteSpace($token)) { throw 'Contract rollback token is empty.' }
  $body=@{operationId=$requestId;expectedActiveContractRevision=$Active;expectedPreviousContractRevision=$Previous}|ConvertTo-Json -Compress
  $url=$Base.TrimEnd('/')+'/_internal/contract-rollout/rollback'
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds($Timeout)
  $last='rollback not attempted'
  $submit=$true
  $requestError=$null
  do {
    if ($submit) {
      $submit=$false
      $requestError=$null
      try { Invoke-RestMethod -Uri $url -Method Post -Headers @{Authorization="Bearer $token"} -ContentType 'application/json' -Body $body -TimeoutSec 5 -ErrorAction Stop | Out-Null }
      catch {
        $requestError=$_.Exception.Message
        # Only a definitive pre-write readiness refusal permits another submit.
        try { $submit=([int]$_.Exception.Response.StatusCode -eq 409 -and ($_.ErrorDetails.Message|ConvertFrom-Json).error -ceq 'previous_not_ready') } catch { $submit=$false }
      }
    }
    try {
      $h=Health $Base
      $a=[string](Optional $h 'activeContractRevision')
      $c=[string](Optional $h 'candidateContractRevision')
      if ($a -eq $Previous -and $c -eq $Active) {
        if ($null -ne $requestError) { Confirm-ContractReceipt $url $token $body 'already-rolled-back' }
        return [pscustomobject]@{status=if($null-eq$requestError){'rolled-back'}else{'reconciled'};activeContractRevision=$a;requestError=$requestError} }
      $last="requestError=$requestError active=$a"
    } catch { $last="requestError=$requestError healthError=$($_.Exception.Message)" }
    Start-Sleep -Milliseconds 500
  } while ([DateTimeOffset]::UtcNow -lt $deadline)
  throw "Contract rollback did not reconcile. Last observation: $last"
}
function Start-Connector([string]$ReleaseRoot,[string]$RuntimeRoot,[string]$LogPrefix) {
  $launcher=Join-Path $ReleaseRoot 'deploy/linux/Start-McpEdgeConnector.sh'
  if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Launcher missing: $launcher" }
  New-Item -ItemType Directory -Force -Path $RuntimeRoot | Out-Null
  $envMap=@{
    HOME=$installationRoot
    PATH='/usr/local/bin:/usr/bin:/bin'
    MCP_RELEASE_ROOT=$ReleaseRoot
    VS_CODE_GPT_STACK_ROOT=$projectRoot
    MCP_ACCESS_STACK_RUNTIME_ROOT=$RuntimeRoot
    MCP_ACCESS_STACK_INSTALLATION_ROOT=$installationRoot
    MCP_EDGE_BASE_URL=$edgeBaseUrl
    MCP_CONNECTOR_TOKEN_FILE=$connectorTokenFile
    VS_CODE_GPT_POLICY_PATH=$policyPath
    MCP_NODE_BINARY='/usr/local/bin/node'
    MCP_CONNECTOR_HANDOVER='1'
    MCP_CONNECTOR_MAX_CONCURRENT_REQUESTS=[string]$maxConcurrentRequests
    ALLOWED_ORIGINS=$allowedOrigins
  }
  Start-Process -FilePath '/usr/bin/bash' -ArgumentList @($launcher,'--from-environment') -WorkingDirectory $projectRoot -Environment $envMap -RedirectStandardOutput ($LogPrefix+'.stdout.log') -RedirectStandardError ($LogPrefix+'.stderr.log') -PassThru
}
function Stop-Connector($Process) {
  if ($null -eq $Process) { return }
  try {
    if (-not $Process.HasExited) {
      & /usr/bin/kill -TERM $Process.Id
      try { $Process.WaitForExit(5000)|Out-Null } catch {}
      if (-not $Process.HasExited) { & /usr/bin/kill -KILL $Process.Id }
    }
  } catch {}
}
function Set-Current([string]$ReleaseRoot) {
  $current=Join-Path $installationRoot 'current'
  $tmp=Join-Path $installationRoot ('.current.'+[guid]::NewGuid().ToString('N'))
  & /usr/bin/ln -s $ReleaseRoot $tmp
  if ($LASTEXITCODE -ne 0) { throw 'Unable to create current release symlink.' }
  & /usr/bin/mv -Tf $tmp $current
  if ($LASTEXITCODE -ne 0) { throw 'Unable to replace current release symlink.' }
}
function Test-PersistentServiceActive([string]$ServiceName) {
  $probe=Start-Process -FilePath '/usr/bin/systemctl' -ArgumentList @('--user','is-active','--quiet',$ServiceName) -WorkingDirectory $installationRoot -NoNewWindow -Wait -PassThru
  return $probe.ExitCode -eq 0
}
function Restart-PersistentService([string]$ServiceName) {
  & /usr/bin/systemctl --user restart $ServiceName
  if ($LASTEXITCODE -ne 0) { throw "Unable to restart user service: $ServiceName" }
}
function Stop-PersistentService([string]$ServiceName) {
  & /usr/bin/systemctl --user stop $ServiceName
  if ($LASTEXITCODE -ne 0) { throw "Unable to stop user service: $ServiceName" }
}

$RequestPath=[IO.Path]::GetFullPath($RequestPath)
$ResultPath=[IO.Path]::GetFullPath($ResultPath)
$request=Get-Content -LiteralPath $RequestPath -Raw|ConvertFrom-Json
if ([int]$request.schemaVersion -ne 1) { throw 'Unsupported Linux cutover request schema.' }

$requestId=[string]$request.requestId
$releaseId=[string]$request.releaseId
$installationRoot=[IO.Path]::GetFullPath([string]$request.installationRoot)
$projectRoot=[IO.Path]::GetFullPath([string]$request.projectRoot)
$edgeRuntimeRoot=[IO.Path]::GetFullPath([string]$request.edgeRuntimeRoot)
$edgeBaseUrl=[string]$request.edgeBaseUrl
$connectorTokenFile=[IO.Path]::GetFullPath([string]$request.connectorTokenFile)
$policyPath=[IO.Path]::GetFullPath([string]$request.policyPath)
$allowedOrigins=[string]$request.allowedOrigins
$maxConcurrentRequests=[int]$request.maxConcurrentRequests
$edgeTaskName=[string]$request.edgeTaskName
$handoverDelaySeconds=[int]$request.handoverDelaySeconds
$startedAt=[DateTimeOffset]::UtcNow.ToString('O')

$statePath=Join-Path $installationRoot 'state/lifecycle-state.v1.json'
$recoveryConfigPath=Join-Path $installationRoot 'state/edge-task-config.v1.json'
$connectorEnvPath=Join-Path $installationRoot 'edge-connector.env'
$connectorEnvBefore=if(Test-Path -LiteralPath $connectorEnvPath -PathType Leaf){Get-Content -LiteralPath $connectorEnvPath -Raw}else{$null}
$connectorEnvRewritten=$false
$runRoot=Split-Path -Parent $ResultPath
$stateBeforeJson=Get-Content -LiteralPath $statePath -Raw
$stateBefore=$stateBeforeJson|ConvertFrom-Json
if ([string]$stateBefore.candidate.releaseId -ne $releaseId) { throw 'Linux cutover candidate changed after request creation.' }
$previousReleaseId=[string]$stateBefore.active.releaseId
$previousReleaseRoot=Join-Path $installationRoot ("releases/$previousReleaseId")
$candidateReleaseRoot=Join-Path $installationRoot ("releases/$releaseId")
$requestStateSha=[string](Optional $request 'expectedStateSha256')
$requestManifestSha=[string](Optional $request 'candidateManifestSha256')
$requestBound=$false
# The first upgrade from a legacy starter may omit both fields. Such a
# request can run its existing cutover but cannot prove an archive attempt.
if ($requestStateSha -or $requestManifestSha) {
  if ($requestStateSha -cnotmatch '^[a-f0-9]{64}$' -or $requestManifestSha -cnotmatch '^[a-f0-9]{64}$' -or
      (Get-FileHash -LiteralPath $statePath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $requestStateSha -or
      [string]$stateBefore.candidate.manifestSha256 -cne $requestManifestSha -or
      (Get-FileHash -LiteralPath (Join-Path $candidateReleaseRoot 'linux-release-manifest.json') -Algorithm SHA256).Hash.ToLowerInvariant() -cne $requestManifestSha) {
    throw 'Linux cutover request state or manifest binding changed.'
  }
  $requestBound=$true
}
$persistentServiceWasActive=Test-PersistentServiceActive $edgeTaskName

$handover=$null
$rollback=$null
$retainHandover=$false
$retainRollback=$false
$localCommitted=$false
$contractPromotionAttempted=$false
$promotionRequired=$false
$activeRevision=$null
$candidateRevision=$null
$previousId=$null
$handoverId=$null
$promotion=[pscustomobject]@{status='not-required';activeContractRevision=$null;requestError=$null}
$failureStage=$null
$failureCode=$null

try {
  Start-Sleep -Seconds $handoverDelaySeconds
  $failureStage='preflight-health';$failureCode='EDGE_HEALTH_FAILED'
  $before=Health $edgeBaseUrl 3
  $previousId=[string](Optional (Optional $before 'runtime') 'connectorInstanceId')
  $activeRevision=[string](Optional $before 'activeContractRevision')
  $candidateRevision=[string](Optional $before 'candidateContractRevision')
  $candidateEpoch=[string](Optional $before 'candidateEpoch')
  if ([string]::IsNullOrWhiteSpace($previousId)-or[string]::IsNullOrWhiteSpace($activeRevision)) { throw 'Current Edge health is missing active identity.' }
  $promotionRequired=-not[string]::IsNullOrWhiteSpace($candidateRevision)

  $failureStage='handover-health';$failureCode='HANDOVER_HEALTH_FAILED'
  $handover=Start-Connector $candidateReleaseRoot (Join-Path $runRoot 'handover-runtime') (Join-Path $runRoot 'handover')
  # Cold startup on the 1 GiB Oracle host can consume the entire former 45s
  # budget before registration. Permit a bounded 120s startup, but stop if
  # the transient process exits. Identity and health gates remain mandatory.
  if ($promotionRequired) {
    $handoverHealth=Wait-Candidate $edgeBaseUrl $activeRevision $candidateRevision $previousId 120 -ConnectorProcess $handover
  } else {
    $handoverHealth=Wait-Selected $edgeBaseUrl $activeRevision @($previousId) 120 -ConnectorProcess $handover
  }
  $handoverId=[string]$handoverHealth.connectorInstanceId

  if ($promotionRequired) {
    $failureStage='contract-promotion';$failureCode='CONTRACT_PROMOTION_FAILED'
    # A lost acknowledgement may leave only the handover serving the new revision.
    $contractPromotionAttempted=$true
    $promotion=Promote-Contract $edgeBaseUrl $connectorTokenFile $activeRevision $candidateRevision -ExpectedCandidateEpoch $candidateEpoch
    $promoted=Wait-Selected $edgeBaseUrl $candidateRevision @($previousId)
    if ([string]$promoted.connectorInstanceId -ne $handoverId) { throw 'Contract promotion did not select handover connector.' }
  }

  $failureStage='local-cutover';$failureCode='LOCAL_CUTOVER_FAILED'
  Set-Current $candidateReleaseRoot
  $newState=$stateBeforeJson|ConvertFrom-Json
  $newState.previous=$newState.active
  $newState.active=$newState.candidate
  $newState.candidate=$null
  $newState.updatedAt=[DateTimeOffset]::UtcNow.ToString('O')
  Write-JsonAtomic $statePath $newState
  $localCommitted=$true

  Restart-PersistentService $edgeTaskName

  $expectedRevision=if($promotionRequired){$candidateRevision}else{$activeRevision}
  $failureStage='post-cutover-health';$failureCode='CUTOVER_POST_HEALTH_FAILED'
  # The persistent process also cold-starts; the outer broker remains bounded to 600s.
  $healthGate=Wait-Selected $edgeBaseUrl $expectedRevision @($previousId,$handoverId) 120
  Stop-Connector $handover
  $handover=$null
  $final=Wait-Selected $edgeBaseUrl $expectedRevision @($previousId,$handoverId)

  $config=[ordered]@{schemaVersion=1;taskName=$edgeTaskName;projectRoot=$projectRoot;runtimeRoot=$edgeRuntimeRoot;edgeBaseUrl=$edgeBaseUrl;connectorTokenFile=$connectorTokenFile;policyPath=$policyPath;allowedOrigins=$allowedOrigins;maxConcurrentRequests=$maxConcurrentRequests;delaySeconds=2;browserEnabled=$false;browserWorkerUrl=$null;browserWorkerTokenFile=$null;updatedAt=[DateTimeOffset]::UtcNow.ToString('O')}
  Write-JsonAtomic $recoveryConfigPath $config

  $connectorEnv=@(
    "VS_CODE_GPT_STACK_ROOT=$projectRoot"
    "MCP_RELEASE_ROOT=$installationRoot/current"
    "MCP_ACCESS_STACK_RUNTIME_ROOT=$edgeRuntimeRoot"
    "MCP_ACCESS_STACK_INSTALLATION_ROOT=$installationRoot"
    "MCP_EDGE_BASE_URL=$edgeBaseUrl"
    "MCP_CONNECTOR_TOKEN_FILE=$connectorTokenFile"
    "VS_CODE_GPT_POLICY_PATH=$policyPath"
    "MCP_NODE_BINARY=/usr/local/bin/node"
    "MCP_CONNECTOR_MAX_CONCURRENT_REQUESTS=$maxConcurrentRequests"
    "ALLOWED_ORIGINS=$allowedOrigins"
  ) -join [Environment]::NewLine
  Write-TextAtomic $connectorEnvPath ($connectorEnv+[Environment]::NewLine)
  & /usr/bin/chmod 600 $connectorEnvPath
  if ($LASTEXITCODE -ne 0) { throw 'Unable to secure canonical Edge Connector environment file.' }
  $connectorEnvRewritten=$true

  # Only after the final health gate. Retention cannot roll back a healthy release.
  $retentionStatus='deferred'
  $retentionRemovedCount=$null
  $retentionRemovedReleases=$null
  try {
    $retentionScript=Join-Path $candidateReleaseRoot 'deploy/common/prune-mcp-v3-local.mjs'
    $retentionNode='/usr/local/bin/node'
    if (-not (Test-Path -LiteralPath $retentionScript -PathType Leaf) -or
        -not (Test-Path -LiteralPath $retentionNode -PathType Leaf)) {
      throw 'Oracle retention prerequisites are missing.'
    }
    $retentionOutput=@(& $retentionNode $retentionScript --oracle-drain $installationRoot $releaseId $previousReleaseId)
    if ($LASTEXITCODE -ne 0) { throw 'Oracle retention requires reconciliation.' }
    $retentionReceipt=($retentionOutput -join '')|ConvertFrom-Json
    if ([string]$retentionReceipt.status -ne 'completed' -or
        $null -eq $retentionReceipt.PSObject.Properties['removedReleases']) {
      throw 'Oracle retention completion was not verified.'
    }
    $retentionNames=@($retentionReceipt.removedReleases)
    if ($retentionNames.Count -ne [int]$retentionReceipt.removedCount -or $retentionNames.Count -gt 100) {
      throw 'Oracle retention count does not match the deleted releases.'
    }
    foreach ($name in $retentionNames) {
      if ([string]$name -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') {
        throw 'Oracle retention returned an invalid release identifier.'
      }
    }
    $retentionStatus='completed'
    $retentionRemovedCount=$retentionNames.Count
    $retentionRemovedReleases=$retentionNames
  }
  catch {
    $retentionStatus='deferred'
    $retentionRemovedCount=$null
    $retentionRemovedReleases=$null
  }
  # Independent audit receipt: failure to persist it must not roll back a healthy cutover.
  try {
    $retentionAudit=[ordered]@{
      schemaVersion=1;requestId=$requestId;releaseId=$releaseId;previousReleaseId=$previousReleaseId
      status=$retentionStatus;removedCount=$retentionRemovedCount
      removedReleases=$retentionRemovedReleases;completedAt=[DateTimeOffset]::UtcNow.ToString('O')
    }
    Write-JsonAtomic (Join-Path $runRoot 'retention-result.json') $retentionAudit
  } catch {
    [Console]::Error.WriteLine('Oracle retention audit receipt could not be persisted.')
  }
  [Console]::Error.WriteLine("Oracle retention status=$retentionStatus removedCount=$retentionRemovedCount")

  $result=[ordered]@{schemaVersion=1;requestId=$requestId;releaseId=$releaseId;status='passed';startedAt=$startedAt;completedAt=[DateTimeOffset]::UtcNow.ToString('O');ownershipMode='edge-only';edgeTask=$edgeTaskName;browserTask=$null;healthGate=[ordered]@{status='passed';connectorInstanceId=[string]$final.connectorInstanceId;catalogContractRevision=[string]$final.catalogContractRevision;executionPlaneReady=[bool]$final.executionPlaneReady;connectorReady=[bool]$final.connectorReady;contractCompatible=[bool]$final.contractCompatible};contractPromotion=[ordered]@{required=[bool]$promotionRequired;status=[string]$promotion.status;activeContractRevision=[string]$final.activeContractRevision;requestError=Optional $promotion 'requestError'};recoveryConfig=$recoveryConfigPath}
  Write-JsonAtomic $ResultPath $result
  exit 0
}
catch {
  $failure=$_
  $recoveryErrors=[Collections.Generic.List[string]]::new()
  $rollbackId=$null
  $contractRollbackStatus='not-attempted'

  if ($localCommitted) {
    try {
      Set-Current $previousReleaseRoot
      [IO.File]::WriteAllText(($statePath+'.rollback.tmp'),$stateBeforeJson,[Text.UTF8Encoding]::new($false))
      [IO.File]::Move(($statePath+'.rollback.tmp'),$statePath,$true)
      if ($connectorEnvRewritten) {
        if ($null -eq $connectorEnvBefore) {
          Remove-Item -LiteralPath $connectorEnvPath -Force -ErrorAction SilentlyContinue
        } else {
          Write-TextAtomic $connectorEnvPath $connectorEnvBefore
          & /usr/bin/chmod 600 $connectorEnvPath
          if ($LASTEXITCODE -ne 0) { throw 'Unable to restore previous Edge Connector environment permissions.' }
        }
      }
    } catch { $recoveryErrors.Add("local rollback: $($_.Exception.Message)") }
  }

  if ($contractPromotionAttempted) {
    try {
      $rollback=Start-Connector $previousReleaseRoot (Join-Path $runRoot 'rollback-runtime') (Join-Path $runRoot 'rollback')
      $rb=Rollback-Contract $edgeBaseUrl $connectorTokenFile $candidateRevision $activeRevision 45
      $contractRollbackStatus=[string]$rb.status
      $rbHealth=Wait-Selected $edgeBaseUrl $activeRevision @($previousId,$handoverId)
      $rollbackId=[string]$rbHealth.connectorInstanceId
    } catch {
      $contractRollbackStatus='failed'
      $retainHandover=$true
      if ($null -ne $rollback) { $retainRollback=$true }
      $recoveryErrors.Add("contract rollback: $($_.Exception.Message)")
    }
  }

  if ($localCommitted) {
    try {
      if ($persistentServiceWasActive) {
        Restart-PersistentService $edgeTaskName
        $excluded=@($previousId,$handoverId)
        if (-not[string]::IsNullOrWhiteSpace($rollbackId)) { $excluded+=$rollbackId }
        $null=Wait-Selected $edgeBaseUrl $activeRevision $excluded 45
        if (-not$retainRollback -and $null-ne$rollback) { Stop-Connector $rollback;$rollback=$null }
        if (-not$retainHandover) { Stop-Connector $handover;$handover=$null }
      } else {
        Stop-PersistentService $edgeTaskName
        if (-not$retainRollback -and $null-ne$rollback) { Stop-Connector $rollback;$rollback=$null }
        if (-not$retainHandover -and $null-ne$handover) { Stop-Connector $handover;$handover=$null }
        if ($retainRollback -or $retainHandover) { throw 'Offline rollback cannot restore the external owner while a transient recovery connector must be retained.' }
        $restored=Wait-Selected $edgeBaseUrl $activeRevision @() 45
        if ([string]$restored.connectorInstanceId -ne $previousId) { throw "Offline rollback selected unexpected connector: $([string]$restored.connectorInstanceId)" }
      }
    } catch {
      if ($null-ne$rollback) { $retainRollback=$true } else { $retainHandover=$true }
      $recoveryErrors.Add("persistent recovery: $($_.Exception.Message)")
    }
  }

  if (-not$retainHandover) { Stop-Connector $handover }
  if (-not$retainRollback) { Stop-Connector $rollback }

  # Record observed liveness at the receipt boundary. A retention request
  # does not imply that either transient process is still running.
  if ($retainHandover -and ($null -eq $handover -or $handover.HasExited)) {
    $retainHandover=$false
    $recoveryErrors.Add('Handover exited before retention.')
  }
  if ($retainRollback -and ($null -eq $rollback -or $rollback.HasExited)) {
    $retainRollback=$false
    $recoveryErrors.Add('Rollback connector exited before retention.')
  }

  $message=$failure.Exception.Message
  if ($recoveryErrors.Count-gt0) { $message+='. Recovery errors: '+($recoveryErrors-join'; ') }
  $recoveryVerified=$false
  if ($requestBound -and $recoveryErrors.Count -eq 0 -and -not$retainHandover -and -not$retainRollback -and
      ($failureStage -ne 'contract-promotion' -or $contractPromotionAttempted) -and
      (-not$contractPromotionAttempted -or $contractRollbackStatus -in @('rolled-back','reconciled'))) {
    try {
      $observedStateSha=(Get-FileHash -LiteralPath $statePath -Algorithm SHA256).Hash.ToLowerInvariant()
      $observedCurrent=(& /usr/bin/readlink -f -- (Join-Path $installationRoot 'current'))
      $recoveryVerified=$LASTEXITCODE -eq 0 -and $observedStateSha -ceq $requestStateSha -and $observedCurrent -ceq $previousReleaseRoot
    } catch { $recoveryVerified=$false }
  }
  $result=[ordered]@{schemaVersion=1;requestId=$requestId;releaseId=$releaseId;status='failed';recoveryVerified=[bool]$recoveryVerified;startedAt=$startedAt;completedAt=[DateTimeOffset]::UtcNow.ToString('O');failureStage=$failureStage;failureCode=$failureCode;rollback=[ordered]@{attempted=[bool]$localCommitted;restoredReleaseId=if($localCommitted){$previousReleaseId}else{$null}};contractRollback=[ordered]@{attempted=[bool]$contractPromotionAttempted;status=$contractRollbackStatus;handoverRetained=[bool]$retainHandover;rollbackConnectorRetained=[bool]$retainRollback};error=$message}
  Write-JsonAtomic $ResultPath $result
  [Console]::Error.WriteLine($message)
  # Keep the existing lifecycle flock and log pipes while recovery is unresolved.
  # The original unit's 600-second limit remains the outer bound, including
  # time spent before this script started. No additional service is created.
  foreach ($child in @($handover,$rollback)) {
    if (($retainHandover -and $child -eq $handover) -or ($retainRollback -and $child -eq $rollback)) {
      $remaining=[int][Math]::Max(0L,600000L-$brokerClock.ElapsedMilliseconds)
      if ($remaining -gt 0) { $null=$child.WaitForExit($remaining) }
    }
  }
  exit 1
}
