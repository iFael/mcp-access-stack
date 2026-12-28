[CmdletBinding()]
param([switch]$RollbackPolicyOnly)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))

& {
    $tokens = $null
    $parseErrors = $null
    $switchPath = Join-Path (Join-Path (Join-Path $root 'deploy') 'windows') 'Invoke-McpV3LocalReleaseSwitch.ps1'
    $switchAst = [Management.Automation.Language.Parser]::ParseFile($switchPath, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count -ne 0) { throw 'Cannot parse the candidate release switch.' }
    $taskHandler = $switchAst.Find({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
            $node.Name -in @('Restore-McpV3LocalTask', 'Get-McpV3LocalRollbackDisposition')
    }, $true)
    $failureHandler = $switchAst.Find({
        param($node)
        $node -is [Management.Automation.Language.CatchClauseAst] -and
            $node.Body.Extent.Text.Contains('$switchError = $_')
    }, $true)
    if ($null -eq $taskHandler -or $null -eq $failureHandler) {
        throw 'Cannot locate the production rollback handler.'
    }
    . ([scriptblock]::Create($taskHandler.Extent.Text))
    $handleFailure = [scriptblock]::Create("try { throw 'fixture-cutover-failed' } catch " + $failureHandler.Body.Extent.Text)

    $TaskName = 'fixture-companion'
    $installation = 'fixture-installation'
    $statePath = 'fixture-release-state'
    $stateBefore = [pscustomobject]@{ active = [pscustomobject]@{ releaseId = 'fixture-previous' } }
    $oldTask = [pscustomobject]@{
        xml = '<previous-task/>'
        enabled = $true
        running = $true
        state = 'Running'
    }
    $disabledTask = [pscustomobject]@{
        xml = '<previous-task-disabled/>'
        enabled = $false
        running = $false
        state = 'Disabled'
    }
    $fixture = [pscustomobject]@{
        Current = $null
        ReadFails = $false
        Effects = [Collections.Generic.List[string]]::new()
    }
    function Get-ScheduledTask {
        param($TaskName, $ErrorAction)
        if ($TaskName -ne 'fixture-companion') { throw 'Not a fixture task.' }
        if ($fixture.ReadFails) { throw [UnauthorizedAccessException]::new('fixture-read-denied') }
        return $fixture.Current
    }
    function Export-ScheduledTask {
        param($TaskName, $ErrorAction)
        if ($TaskName -ne 'fixture-companion' -or $null -eq $fixture.Current) { throw 'Not a fixture task.' }
        return $fixture.Current.Xml
    }
    function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force) $fixture.Effects.Add('register') }
    function Enable-ScheduledTask { param($TaskName) $fixture.Effects.Add('enable') }
    function Disable-ScheduledTask { param($TaskName) $fixture.Effects.Add('disable') }
    function Start-ScheduledTask { param($TaskName) $fixture.Effects.Add('start') }
    function Stop-McpV3LocalTask { param($Name) $fixture.Effects.Add('stop') }
    function Stop-McpV3LocalCompanionLaunchers { param($InstallationRoot) $fixture.Effects.Add('stop-launchers') }
    function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm) $fixture.Effects.Add('unregister') }
    function Enter-McpWindowsExecutionNodeOperationMutex { param($InstallationRoot) return 'fixture-mutex' }
    function Exit-McpWindowsExecutionNodeOperationMutex { param($Mutex) }
    function Write-McpWindowsExecutionNodeState { param($Path, $Value) $fixture.Effects.Add('rewrite-state') }
    function Read-McpWindowsExecutionNodeState { param($Path) return $stateBefore }

    $runningOld = [pscustomobject]@{ Xml = $oldTask.xml; Settings = [pscustomobject]@{ Enabled = $true }; State = 'Running' }
    $stoppedOld = [pscustomobject]@{ Xml = $oldTask.xml; Settings = [pscustomobject]@{ Enabled = $true }; State = 'Ready' }
    $unknown = [pscustomobject]@{ Xml = '<unknown-task/>'; Settings = [pscustomobject]@{ Enabled = $true }; State = 'Running' }
    $requiresVerification = 'LOCAL_TASK_ROLLBACK_REQUIRES_VERIFICATION'
    $cases = @(
        @{ name = 'missing previous task is not registered'; prior = $oldTask; current = $null; promoted = $true; error = $requiresVerification },
        @{ name = 'disabled snapshot is not restored'; prior = $disabledTask; current = $null; promoted = $true; error = $requiresVerification },
        @{ name = 'unknown ownership is not modified'; prior = $oldTask; current = $unknown; promoted = $true; error = $requiresVerification },
        @{ name = 'availability unknown on denied read'; prior = $oldTask; current = $null; readFails = $true; promoted = $false; error = $requiresVerification },
        @{ name = 'unchanged running task is left alone'; prior = $oldTask; current = $runningOld; promoted = $false; error = 'fixture-cutover-failed' },
        @{ name = 'stopped previous task is not restarted'; prior = $oldTask; current = $stoppedOld; promoted = $false; error = $requiresVerification },
        @{ name = 'promoted pointer is not reverted without proof'; prior = $oldTask; current = $runningOld; promoted = $true; error = $requiresVerification },
        @{ name = 'attempted promotion with unknown result is not intact'; prior = $oldTask; current = $runningOld; promoted = $false; promotionAttempted = $true; error = $requiresVerification },
        @{ name = 'new task without a prior snapshot is not modified'; prior = $null; current = $unknown; promoted = $true; error = $requiresVerification }
    )
    foreach ($case in $cases) {
        $taskSnapshot = $case.prior
        $fixture.Current = $case.current
        $fixture.ReadFails = $case.ContainsKey('readFails') -and $case.readFails
        $fixture.Effects.Clear()
        $promoted = $case.promoted
        $promotionAttempted = $promoted -or ($case.ContainsKey('promotionAttempted') -and $case.promotionAttempted)
        $failure = $null
        try { & $handleFailure }
        catch { $failure = $_.Exception }
        if ($fixture.Effects.Count -ne 0) {
            throw ("Rollback fixture '{0}' performed forbidden effects: {1}." -f $case.name, ($fixture.Effects -join ', '))
        }
        if ($null -eq $failure -or $failure.Message -cne $case.error) {
            throw ("Rollback fixture '{0}' did not report the expected terminal reason." -f $case.name)
        }
        if ($case.error -eq $requiresVerification -and $failure.InnerException.Message -cne 'fixture-cutover-failed') {
            throw 'The bounded rollback status must preserve the original switch failure as its cause.'
        }
    }
    Write-Output "Local rollback policy: $($cases.Count) fixture cases passed."
}

if ($RollbackPolicyOnly) { return }

# Exercise the Windows owner's revocable observation without a live session.
& (Join-Path $root 'tooling/vm1_owner_client/Test-Observation.ps1')

function Read-ProjectFile {
    param([Parameter(Mandatory = $true)][string]$RelativePath)
    $path = Join-Path $root $RelativePath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Required MCP V3 local lifecycle file is missing: $RelativePath"
    }
    return Get-Content -LiteralPath $path -Raw
}

function Assert-ContainsAll {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string[]]$Tokens
    )
    foreach ($token in $Tokens) {
        if (-not $Source.Contains($token)) {
            throw "$Label is missing required token: $token"
        }
    }
}

function Assert-ContainsNone {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string[]]$Tokens
    )
    foreach ($token in $Tokens) {
        if ($Source.Contains($token)) {
            throw "$Label contains forbidden token: $token"
        }
    }
}

$taskInstaller = Read-ProjectFile 'deploy\windows\Install-McpV3LocalTask.ps1'
Assert-ContainsAll -Label 'MCP V3 local task installer' -Source $taskInstaller -Tokens @(
    "Resolve-McpV3Artifact -Id 'node-host-launcher'",
    "Resolve-McpV3Artifact -Id 'node-runtime'",
    "Resolve-McpV3Artifact -Id 'local-companion-runtime'",
    "Resolve-McpV3Artifact -Id 'browser-credential-broker'",
    "Resolve-McpV3Artifact -Id 'elevation-broker'",
    '-LogonType Interactive',
    '-RunLevel Limited',
    'Set-McpWindowsScheduledTaskOwnerAccess',
    'Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force',
    'MCP_V3_CONFIG_PATH',
    'MCP_V3_RELEASE_ROOT'
)
Assert-ContainsNone -Label 'MCP V3 local task installer' -Source $taskInstaller -Tokens @(
    'MCP_CONNECTOR_TOKEN',
    'MCP_OWNER_TOKEN',
    'VS_CODE_GPT_POLICY_PATH',
    'RunLevel Highest',
    'LocalSystem'
)

$installer = Read-ProjectFile 'deploy\windows\Install-McpV3Local.ps1'
Assert-ContainsAll -Label 'MCP V3 local installer' -Source $installer -Tokens @(
    'Stage-McpWindowsExecutionNodeCandidate.ps1',
    'Invoke-McpV3LocalReleaseSwitch.ps1',
    'Install-McpV3LocalUpdateTask.ps1',
    'Get-McpV3LocalDefaultStateRoot',
    'Assert-McpWindowsScheduledTaskPathVisibility',
    'Where-Object { [string]$_.id -eq ''node-host-launcher'' }',
    'Where-Object { [string]$_.id -eq ''node-runtime'' }',
    '[string]$distribution.edgeBaseUrl',
    'edgeBaseUrl = $edgeOrigin',
    'No connector token or manual workspace policy is required.'
)
Assert-ContainsNone -Label 'MCP V3 local installer' -Source $installer -Tokens @(
    'ConnectorTokenFile',
    'OwnerTokenFile',
    'PolicyPath',
    'MCP_CONNECTOR_TOKEN',
    "Join-Path $env:LOCALAPPDATA 'MCP V3'"
)

$switch = Read-ProjectFile 'deploy\windows\Invoke-McpV3LocalReleaseSwitch.ps1'
Assert-ContainsAll -Label 'MCP V3 local release switch' -Source $switch -Tokens @(
    'Export-ScheduledTask',
    'Invoke-McpWindowsExecutionNodeCutover.ps1',
    'Install-McpV3LocalTask.ps1',
    'Get-McpV3LocalRollbackDisposition',
    'Stop-McpV3LocalCompanionLaunchers',
    'Wait-McpV3LocalHandover',
    '[int]$HandoverWaitSeconds = 90',
    '-TimeoutSeconds $HandoverWaitSeconds',
    'sourceAlive=$sourceAlive',
    'sourceLauncherAlive=$sourceLauncherAlive',
    'launcherPid = [int]$sourceLauncherProcess.ProcessId',
    'taskkill.exe /PID ([string]$Source.launcherPid) /T /F',
    '$oldLauncherExited',
    'companion-instance.v1.json',
    '-MultipleInstances Parallel',
    '-HandoverFromInstanceId',
    '-AllowRunningReplacement',
    '-MultipleInstances IgnoreNew',
    'zeroGapHandover = $usedZeroGapHandover',
    'McpNodeHostLauncher.exe',
    'companion-cli.js',
    'taskkill.exe',
    'LOCAL_TASK_ROLLBACK_REQUIRES_VERIFICATION',
    'Start-ScheduledTask -TaskName $TaskName'
)

$updater = Read-ProjectFile 'deploy\windows\Update-McpV3Local.ps1'
Assert-ContainsAll -Label 'MCP V3 local updater' -Source $updater -Tokens @(
    'Update-McpAccessStack.ps1',
    'Invoke-McpV3LocalReleaseSwitch.ps1',
    'targetReleaseRoot = Join-Path $installation ("releases\$expectedReleaseId")',
    "switchScript = Join-Path `$targetReleaseRoot 'deploy\windows\Invoke-McpV3LocalReleaseSwitch.ps1'",
    'Get-McpV3LocalDefaultStateRoot',
    "status = 'up-to-date'",
    "status = 'updated'"
)

$catalogSelector = Read-ProjectFile 'deploy\common\select-mcp-v3-release.mjs'
Assert-ContainsAll -Label 'shared published-release selection' -Source $catalogSelector -Tokens @(
    'selectPublishedRelease',
    'compareReleaseTags',
    'assetSuffix',
    'RELEASE_CATALOG_REFUSED'
)
Assert-ContainsAll -Label 'Windows selector integration' -Source $updater -Tokens @(
    'select-mcp-v3-release.mjs',
    'Assert-McpWindowsExecutionNodeRelease',
    'windows-x64.zip'
)
$distributor = Read-ProjectFile 'deploy\windows\New-McpPublicDistribution.ps1'
Assert-ContainsAll -Label 'signed Windows distribution selector' -Source $distributor -Tokens @(
    'deploy\common\select-mcp-v3-release.mjs',
    '$catalogSelectorTarget'
)

$updateTask = Read-ProjectFile 'deploy\windows\Install-McpV3LocalUpdateTask.ps1'
Assert-ContainsAll -Label 'MCP V3 local auto-update task' -Source $updateTask -Tokens @(
    '-ExecutionPolicy RemoteSigned',
    'state.active.releaseId',
    'Invoke-McpV3LocalUpdateTask.ps1',
    'Get-Command pwsh.exe -CommandType Application -ErrorAction Stop',
    '-ExecutionTimeLimit (New-TimeSpan -Minutes 45)',
    '-UpdaterTaskName',
    '-LogonType Interactive',
    '-RunLevel Limited',
    'Set-McpWindowsScheduledTaskOwnerAccess',
    'updater\Invoke-McpV3LocalActiveUpdater.ps1',
    '-ExecutionPolicy RemoteSigned -File',
    'updater\settings.json',
    'autoUpdate = [bool]$Activate',
    'Enable-ScheduledTask -TaskName $TaskName',
    '-RepetitionInterval (New-TimeSpan -Minutes $PollMinutes)',
    'Repetition.Interval -eq $pollInterval',
    # The windowless launcher runs pwsh so the 5-minute poll shows no console.
    'updater\McpNodeHostLauncher.exe',
    '--restart-on-failure false',
    'New-ScheduledTaskAction -Execute $launcher'
)
# Endpoint protection treats hidden tasks and encoded PowerShell as malware signals.
Assert-ContainsNone -Label 'MCP V3 local auto-update task' -Source $updateTask -Tokens @('-EncodedCommand', '-Hidden')
$localTaskInstaller = Read-ProjectFile 'deploy\windows\Install-McpV3LocalTask.ps1'
Assert-ContainsNone -Label 'MCP V3 local task visibility' -Source $localTaskInstaller -Tokens @('-Hidden')
Assert-ContainsAll -Label 'MCP V3 local task handover contract' -Source $localTaskInstaller -Tokens @(
    "[ValidateSet('IgnoreNew', 'Parallel')]",
    'MCP_V3_HANDOVER_FROM_INSTANCE_ID',
    'AllowRunningReplacement',
    '-MultipleInstances $MultipleInstances'
)

Assert-ContainsNone -Label 'MCP V3 local auto-update task' -Source $updateTask -Tokens @(
    'ExecutionPolicy Bypass',
    'RunLevel Highest',
    'WindowsPowerShell\v1.0\powershell.exe',
    'MCP_CONNECTOR_TOKEN'
)

$updateHandoff = Read-ProjectFile 'deploy\windows\Start-McpV3LocalUpdate.ps1'
Assert-ContainsAll -Label 'MCP V3 local update handoff' -Source $updateHandoff -Tokens @(
    'update-request.v1.json',
    'Get-ScheduledTask -TaskName $UpdaterTaskName',
    'updater\Invoke-McpV3LocalActiveUpdater.ps1',
    '[IO.FileMode]::CreateNew',
    "status = 'accepted'",
    'restoreEnabled',
    'resultPath'
)
# The companion runs this handoff as its own child, and endpoint protection
# kills a node process whose child changes or starts a Scheduled Task.
Assert-ContainsNone -Label 'MCP V3 local update handoff' -Source $updateHandoff -Tokens @(
    'RunLevel Highest',
    'LocalSystem',
    'ExecutionPolicy Bypass',
    'Register-ScheduledTask',
    'Enable-ScheduledTask',
    'Disable-ScheduledTask',
    'Start-ScheduledTask',
    'Install-McpV3LocalUpdateTask.ps1 -InstallationRoot $'
)

$updateRunner = Read-ProjectFile 'deploy\windows\Invoke-McpV3LocalUpdateTask.ps1'
Assert-ContainsAll -Label 'MCP V3 local update task runner' -Source $updateRunner -Tokens @(
    'update-request.v1.json',
    'Update-McpV3Local.ps1',
    "status = 'succeeded'",
    "status = 'failed'",
    'updater\settings.json',
    'no-request-and-auto-update-off',
    'auto-update-checked-recently',
    'updater\last-auto-check.json',
    'result-$operationId.json'
)
Assert-ContainsNone -Label 'MCP V3 local update task runner' -Source $updateRunner -Tokens @('Disable-ScheduledTask')

$uninstaller = Read-ProjectFile 'deploy\windows\Uninstall-McpV3Local.ps1'
Assert-ContainsAll -Label 'MCP V3 local uninstaller' -Source $uninstaller -Tokens @(
    'Test-McpWindowsAccountIdentityEquivalent',
    'Get-McpV3LocalDefaultStateRoot',
    '--mode delete --target $target',
    '[switch]$PurgeRepositories',
    'repositoriesPreserved = -not [bool]$PurgeRepositories',
    'Repositórios',
    'Assert-McpV3RemovalBoundary',
    '[char[]]@(',
    '[IO.Path]::DirectorySeparatorChar',
    '[IO.Path]::AltDirectorySeparatorChar',
    '.TrimEnd($trimChars)'
)

$stager = Read-ProjectFile 'deploy\windows\Stage-McpWindowsExecutionNodeCandidate.ps1'
Assert-ContainsAll -Label 'MCP V3 Windows execution-node staging retry' -Source $stager -Tokens @(
    'Move-McpWindowsExecutionNodeDirectoryWithRetry',
    '[IO.IOException]',
    '[System.UnauthorizedAccessException]',
    'Start-Sleep -Milliseconds $delay',
    'directory move failed after {0} attempts'
)

$immutableReleaseBuilder = Read-ProjectFile 'deploy\windows\New-McpRelease.ps1'
Assert-ContainsAll -Label 'Immutable Windows runtime dependencies' -Source $immutableReleaseBuilder -Tokens @(
    "'packages/update-control-contract'",
    'oracle-control-caller.js',
    'Immutable Windows release cannot load its Oracle runtime dependencies.'
)

$distribution = Read-ProjectFile 'deploy\windows\New-McpPublicDistribution.ps1'
Assert-ContainsAll -Label 'MCP V3 public distribution' -Source $distribution -Tokens @(
    'Install-McpV3Local.ps1',
    'Install-McpV3LocalTask.ps1',
    'Install-McpV3LocalUpdateTask.ps1',
    'Invoke-McpV3LocalReleaseSwitch.ps1',
    'Invoke-McpV3LocalUpdateTask.ps1',
    'Start-McpV3LocalUpdate.ps1',
    'Update-McpV3Local.ps1',
    'Uninstall-McpV3Local.ps1',
    "id = 'local-companion'",
    "-Id 'local-companion-runtime'",
    'edgeBaseUrl = $edgeOrigin',
    'native/McpElevationBroker.exe'
)

$executionCommon = Read-ProjectFile 'deploy\windows\WindowsExecutionNode.Common.ps1'
Assert-ContainsAll -Label 'MCP V3 execution manifest verifier' -Source $executionCommon -Tokens @(
    'Get-McpV3LocalDefaultStateRoot',
    'Join-Path (Join-Path $profileRoot ''MCP V3'') ''Local''',
    'Assert-McpWindowsScheduledTaskPathVisibility',
    'Filesystem redirection or virtualization is active.',
    "'edge-runtime', 'browser-worker', 'local-companion'",
    "'local-companion-runtime'",
    'node_modules/@vs-code-gpt/remote-mcp-gateway/dist/companion-cli.js'
)

$elevationBroker = Read-ProjectFile 'tooling\windows-elevation-broker\McpElevationBroker.cs'
Assert-ContainsAll -Label 'MCP V3 Windows elevation broker' -Source $elevationBroker -Tokens @(
    'Require(values, "request")',
    'Require(values, "sha256")',
    'Require(values, "nonce")',
    'SHA256.Create()',
    'request.cancelPath',
    'WriteResponseAtomic',
    'powershell.exe',
    'pwsh.exe',
    'cmd.exe'
)
Assert-ContainsNone -Label 'MCP V3 Windows elevation broker' -Source $elevationBroker -Tokens @(
    'LocalSystem',
    'CreateService',
    'NamedPipeServerStream'
)

$companion = Read-ProjectFile 'services\mcp-gateway\src\companion-cli.ts'
Assert-ContainsAll -Label 'MCP V3 companion runtime' -Source $companion -Tokens @(
    'PersonalBrowserBridge',
    'WindowsElevationBroker',
    'resolveCanonicalStackRoot',
    'VS_CODE_GPT_STACK_ROOT',
    'mcp_v3_local_stack_root_resolved',
    '"browser"',
    '"elevation"',
    'Repositórios'
)
# The companion drives only the user's own Chrome; it never starts a managed profile.
Assert-ContainsNone -Label 'MCP V3 companion runtime' -Source $companion -Tokens @(
    'LocalBrowserWorker',
    'local-browser-worker'
)

# The five-minute updater supervises liveness even when the version check
# is disabled or postponed. Exercise the real recovery function with mocks;
# never touch a real Windows Scheduled Task from this test.
Assert-ContainsAll -Label 'MCP V3 companion recovery' -Source $updateRunner -Tokens @(
    'Ensure-McpV3LocalCompanionRunning',
    'restart-proof-unavailable',
    'Test-McpWindowsAccountIdentityEquivalent',
    'companionRecovery = $companionRecovery',
    "if ([string]`$task.State -eq 'Running')",
    "if (-not [bool]`$task.Settings.Enabled"
)
Assert-ContainsNone -Label 'MCP V3 recovery task changes' -Source $updateRunner -Tokens @(
    'Start-ScheduledTask',
    'Register-ScheduledTask',
    'Enable-ScheduledTask',
    'Disable-ScheduledTask',
    'Stop-ScheduledTask'
)
$recoveryBeforeDaily = $updateRunner.IndexOf('$companionRecovery = Ensure-McpV3LocalCompanionRunning')
$dailySkip = $updateRunner.IndexOf("reason = 'auto-update-checked-recently'")
if ($recoveryBeforeDaily -lt 0 -or $dailySkip -lt $recoveryBeforeDaily) {
    throw 'Companion recovery must run before the version-check idle path.'
}

$parseTokens = $null
$parseErrors = $null
$runnerAst = [Management.Automation.Language.Parser]::ParseInput($updateRunner, [ref]$parseTokens, [ref]$parseErrors)
if ($null -ne $parseErrors -and $parseErrors.Count -gt 0) {
    throw "MCP V3 local updater has a PowerShell syntax error: $($parseErrors[0].Message)"
}
$recoveryAst = $runnerAst.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Ensure-McpV3LocalCompanionRunning'
}, $true)
if ($null -eq $recoveryAst) {
    throw 'MCP V3 local companion recovery function is missing.'
}
. ([scriptblock]::Create($recoveryAst.Extent.Text))

$script:mockInstallation = [IO.Path]::GetFullPath((Join-Path $root '.mock-companion-recovery'))
$script:mockStateRoot = Join-Path $script:mockInstallation 'state'
$script:mockReleaseId = '1.1.0-companion.123'
$script:mockReleaseRoot = [IO.Path]::GetFullPath((Join-Path $script:mockInstallation ("releases\$($script:mockReleaseId)")))
$script:mockLauncher = [IO.Path]::GetFullPath((Join-Path $script:mockReleaseRoot 'compat\McpNodeHostLauncher.exe'))
$script:mockUser = 'CPX\recovery-test'
$script:mockStarts = 0
$script:mockVerifications = 0
$script:mockTask = [pscustomobject]@{
    TaskPath = '\'
    State = 'Ready'
    Settings = [pscustomobject]@{ Enabled = $true; MultipleInstances = 'IgnoreNew' }
    Principal = [pscustomobject]@{ UserId = $script:mockUser; LogonType = 'Interactive'; RunLevel = 'Limited' }
    Actions = @([pscustomobject]@{
        Execute = $script:mockLauncher
        WorkingDirectory = $script:mockReleaseRoot
        Arguments = "MCP_V3_RELEASE_ROOT=$($script:mockReleaseRoot) MCP_V3_STATE_ROOT=$($script:mockStateRoot) companion-cli.js"
    })
}
function Get-ScheduledTask {
    param($TaskName, $TaskPath, $ErrorAction)
    if ($TaskName -ne 'MCP V3 local companion' -or $TaskPath -ne '\') { throw 'Unexpected recovery task.' }
    return $script:mockTask
}
function Start-ScheduledTask {
    param($TaskName, $TaskPath, $ErrorAction)
    $script:mockStarts++
    $script:mockTask.State = 'Running'
}
function Test-McpWindowsAccountIdentityEquivalent { param($Left, $Right) return $Left -eq $Right }
function Get-McpWindowsExecutionNodeStatePath { param($InstallationRoot) return 'mock-release-state' }
function Read-McpWindowsExecutionNodeState {
    param($Path)
    return [pscustomobject]@{ active = [pscustomobject]@{ releaseId = $script:mockReleaseId; manifestSha256 = ('a' * 64) } }
}
function Assert-McpPublicFile { param($Path, [switch]$AllowUnsignedDevelopment) $script:mockVerifications++ }

$recoveryArgs = @{
    InstallationRoot = $script:mockInstallation
    StateRoot = $script:mockStateRoot
    TaskName = 'MCP V3 local companion'
    CurrentUser = $script:mockUser
}
$companionRecovery = Ensure-McpV3LocalCompanionRunning @recoveryArgs
if ($companionRecovery -cne 'restart-proof-unavailable' -or
    $script:mockStarts -ne 0 -or $script:mockVerifications -ne 0) {
    throw 'Ready task accepted without fresh release proof.'
}

# The automatic caller must not use version-selection/update as a second path
# after Ready recovery was declined. Execute its actual early-return statement.
$periodicGate = $runnerAst.Find({
    param($node)
    $node -is [Management.Automation.Language.IfStatementAst] -and
        $node.Clauses[0].Item1.Extent.Text -eq "`$companionRecovery -eq 'restart-proof-unavailable'"
}, $true)
$settingsOffset = $updateRunner.IndexOf("`$settingsPath = Join-Path", $recoveryBeforeDaily)
if ($null -eq $periodicGate -or $settingsOffset -lt 0 -or
    $periodicGate.Extent.StartOffset -le $recoveryBeforeDaily -or $periodicGate.Extent.EndOffset -ge $settingsOffset) {
    throw 'Periodic recovery refusal must precede updater selection.'
}
$periodicGateFixture = [scriptblock]::Create($periodicGate.Extent.Text + "`nthrow 'Unverified recovery fell through to version selection.'")
$periodicResult = & $periodicGateFixture | ConvertFrom-Json
if ($periodicResult.status -cne 'idle' -or $periodicResult.reason -cne 'companion-restart-proof-unavailable' -or
    $periodicResult.companionRecovery -cne 'restart-proof-unavailable') {
    throw 'Periodic task did not report the deferred recovery state.'
}
$ordinaryGateFixture = [scriptblock]::Create($periodicGate.Extent.Text + "`n'continued'")
foreach ($observed in @('running', 'disabled')) {
    $companionRecovery = $observed
    if ((& $ordinaryGateFixture) -cne 'continued') {
        throw 'The Ready-only guard interrupted ordinary updater control flow.'
    }
}
$script:mockTask.State = 'Running'
if ((Ensure-McpV3LocalCompanionRunning @recoveryArgs) -ne 'running' -or $script:mockStarts -ne 0) {
    throw 'Running companion must not be restarted.'
}
$script:mockTask.State = 'Disabled'
$script:mockTask.Settings.Enabled = $false
if ((Ensure-McpV3LocalCompanionRunning @recoveryArgs) -ne 'disabled' -or $script:mockStarts -ne 0) {
    throw 'Intentionally disabled companion must not be started.'
}
$script:mockTask.State = 'Ready'
$script:mockTask.Settings.Enabled = $true
$script:mockTask.Actions[0].Execute = 'C:\unexpected-launcher.exe'
try {
    $null = Ensure-McpV3LocalCompanionRunning @recoveryArgs
    throw 'Mismatched companion action was allowed.'
}
catch {
    if ($_.Exception.Message -notmatch 'differs from the active release') { throw }
}
$script:mockTask.Actions[0].Execute = $script:mockLauncher
$script:mockTask.Principal.UserId = 'CPX\other-user'
try {
    $null = Ensure-McpV3LocalCompanionRunning @recoveryArgs
    throw 'Companion recovery accepted a different owner.'
}
catch {
    if ($_.Exception.Message -notmatch 'differs from the active release') { throw }
}
$script:mockTask.Principal.UserId = $script:mockUser
$script:mockTask.TaskPath = '\Unexpected\'
try {
    $null = Ensure-McpV3LocalCompanionRunning @recoveryArgs
    throw 'Companion recovery accepted a task outside the expected root path.'
}
catch {
    if ($_.Exception.Message -notmatch 'differs from the active release') { throw }
}
$script:mockTask.TaskPath = '\'
if ($script:mockStarts -ne 0) {
    throw 'Companion recovery started a task without proof.'
}

# Verification for a retry must observe, not restart, the old companion.
& {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ("mcp-recovery-proof-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path (Join-Path $fixture 'state') | Out-Null
    $originalArguments = $script:mockTask.Actions[0].Arguments
    try {
        $argsForProof = $recoveryArgs.Clone()
        $argsForProof.StateRoot = $fixture
        $script:mockTask.Actions[0].Arguments = "MCP_V3_RELEASE_ROOT=$($script:mockReleaseRoot) MCP_V3_STATE_ROOT=$fixture companion-cli.js"
        $script:mockTask.State = 'Ready'
        if ((Ensure-McpV3LocalCompanionRunning @argsForProof -VerifyOnly) -ne 'unverified' -or $script:mockStarts -ne 0) {
            throw 'Read-only proof attempted to restart the companion.'
        }
        $script:mockTask.State = 'Running'
        $lockPath = Join-Path $fixture 'state\companion-instance.v1.json'
        @{ instanceId = 'fixture'; pid = 42; releaseRoot = $script:mockReleaseRoot } |
            ConvertTo-Json | Set-Content -LiteralPath $lockPath
        $script:mockProofPath = Join-Path $script:mockReleaseRoot 'runtime\node\node.exe'
        function Get-Process { param($Id, $ErrorAction) return [pscustomobject]@{ Path = $script:mockProofPath } }
        if ((Ensure-McpV3LocalCompanionRunning @argsForProof -VerifyOnly) -ne 'running') {
            throw 'Exact live companion recovery proof was rejected.'
        }
        $script:mockProofPath = Join-Path $fixture 'different.exe'
        if ((Ensure-McpV3LocalCompanionRunning @argsForProof -VerifyOnly) -ne 'unverified') {
            throw 'Recovery proof accepted a different executable.'
        }
        # Scheduler metadata may still say Running after either the task entry
        # or its launcher becomes unavailable. Never use that as recovery proof.
        $script:mockProofPath = Join-Path $script:mockReleaseRoot 'runtime\node\node.exe'
        $proofProbe = @{ Fault = ''; Tasks = 0; Files = 0; Processes = 0; Effects = 0 }
        function Get-ScheduledTask {
            param($TaskName, $TaskPath, $ErrorAction)
            $proofProbe.Tasks++
            if ($TaskName -ne 'MCP V3 local companion' -or $TaskPath -ne '\') { throw 'Unexpected fixture task.' }
            if ($proofProbe.Fault -eq 'task-absent') { return }
            return $script:mockTask
        }
        function Assert-McpPublicFile {
            param($Path, [switch]$AllowUnsignedDevelopment)
            $proofProbe.Files++
            if ($Path -cne $script:mockLauncher) { throw 'Unexpected fixture launcher.' }
            if ($proofProbe.Fault -eq 'launcher-absent') { throw 'fixture launcher missing' }
            if ($proofProbe.Fault -eq 'launcher-denied') {
                throw [UnauthorizedAccessException]::new('fixture launcher access denied')
            }
        }
        function Get-Process {
            param($Id, $ErrorAction)
            $proofProbe.Processes++
            if ($Id -ne 42) { throw 'Unexpected fixture process.' }
            return [pscustomobject]@{ Path = $script:mockProofPath }
        }
        function Deny-FixtureRecoveryEffect {
            $proofProbe.Effects++
            throw 'VerifyOnly attempted a recovery effect.'
        }
        function Start-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Stop-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Enable-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Disable-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Register-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Unregister-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Set-ScheduledTask { Deny-FixtureRecoveryEffect }
        function Import-Clixml { Deny-FixtureRecoveryEffect }
        function Start-Process { Deny-FixtureRecoveryEffect }

        $originalLock = [IO.File]::ReadAllText($lockPath)
        $originalTask = $script:mockTask | ConvertTo-Json -Depth 6 -Compress
        foreach ($failure in @(
            @{ Fault = 'task-absent'; Files = 0; Error = 'MCP V3 local companion task is missing or ambiguous.' }
            @{ Fault = 'launcher-absent'; Files = 1; Error = 'fixture launcher missing' }
            @{ Fault = 'launcher-denied'; Files = 1; Error = 'fixture launcher access denied' }
        )) {
            $proofProbe.Fault = $failure.Fault
            $proofProbe.Tasks = $proofProbe.Files = $proofProbe.Processes = 0
            $denial = $null
            try { $null = Ensure-McpV3LocalCompanionRunning @argsForProof -VerifyOnly }
            catch { $denial = $_.Exception }
            if ($null -eq $denial -or $denial.Message -cne $failure.Error -or
                ($failure.Fault -eq 'launcher-denied' -and $denial -isnot [UnauthorizedAccessException]) -or
                $proofProbe.Tasks -ne 1 -or $proofProbe.Files -ne $failure.Files -or $proofProbe.Processes -ne 0) {
                throw "VerifyOnly did not fail closed at the expected inspection for $($failure.Fault)."
            }
        }
        $proofProbe.Fault = ''
        $proofProbe.Tasks = $proofProbe.Files = $proofProbe.Processes = 0
        if ((Ensure-McpV3LocalCompanionRunning @argsForProof -VerifyOnly) -ne 'running' -or
            $proofProbe.Tasks -ne 1 -or $proofProbe.Files -ne 1 -or $proofProbe.Processes -ne 1) {
            throw 'Healthy proof failed the negative fixture control.'
        }
        if ($proofProbe.Effects -ne 0 -or [IO.File]::ReadAllText($lockPath) -cne $originalLock -or
            ($script:mockTask | ConvertTo-Json -Depth 6 -Compress) -cne $originalTask) {
            throw 'Recovery verification attempted an effect or changed proof state.'
        }
        if ($script:mockStarts -ne 0) { throw 'Recovery verification changed task state.' }
    }
    finally {
        $script:mockTask.Actions[0].Arguments = $originalArguments
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}



# Execute the actual handoff publishing block with a simulated scheduler state.
# No real task, identity, installation or release is touched.
$handoffBlockStart = $updateHandoff.IndexOf('$updaterActions = @($existingTask.Actions)')
if ($handoffBlockStart -lt 0) { throw 'Updater handoff publication block is missing.' }
$handoffBlock = [scriptblock]::Create($updateHandoff.Substring($handoffBlockStart))
$handoffFixture = Join-Path ([IO.Path]::GetTempPath()) ("mcp-handoff-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $handoffFixture | Out-Null
try {
    $state = $handoffFixture
    $requestPath = Join-Path $state 'update-request.v1.json'
    $Tag = 'v1.1.0-companion.456'
    $UpdaterTaskName = 'MCP V3 local updater'
    $reinstall = 'fixture'
    $currentState = [pscustomobject]@{ active = [pscustomobject]@{ releaseId = '1.1.0-companion.123' } }
    $existingTask = [pscustomobject]@{
        State = 'Running'
        Settings = [pscustomobject]@{ Enabled = $true; MultipleInstances = 'IgnoreNew' }
        Actions = @([pscustomobject]@{ Arguments = '-File "C:\fixture\updater\Invoke-McpV3LocalActiveUpdater.ps1"' })
    }
    $accepted = & $handoffBlock | ConvertFrom-Json
    $pending = Get-Content -LiteralPath $requestPath -Raw
    $request = $pending | ConvertFrom-Json
    if ($accepted.status -ne 'accepted' -or $accepted.operationId -ne $request.operationId -or $request.tag -ne $Tag) {
        throw 'A running periodic updater did not accept the exact request.'
    }
    try {
        $null = & $handoffBlock
        throw 'A second handoff overwrote an existing request.'
    }
    catch {
        if ($_.Exception.Message -notmatch 'already pending') { throw }
    }
    if ((Get-Content -LiteralPath $requestPath -Raw) -cne $pending) {
        throw 'Duplicate handoff altered the first request.'
    }
    Remove-Item -LiteralPath $requestPath
    $existingTask.State = 'Ready'
    $ready = & $handoffBlock | ConvertFrom-Json
    if ($ready.status -ne 'accepted' -or $ready.operationId -eq $accepted.operationId) {
        throw 'A ready updater did not accept a new request.'
    }
    Remove-Item -LiteralPath $requestPath
    $existingTask.State = 'Unknown'
    try {
        $null = & $handoffBlock
        throw 'Unknown updater state was accepted.'
    }
    catch {
        if ($_.Exception.Message -notmatch 'not available') { throw }
    }
    $existingTask.State = 'Running'
    $existingTask.Settings.MultipleInstances = 'Parallel'
    try {
        $null = & $handoffBlock
        throw 'Concurrent updater task instances were accepted.'
    }
    catch {
        if ($_.Exception.Message -notmatch 'multiple instances') { throw }
    }
    if (Test-Path -LiteralPath $requestPath) { throw 'A rejected handoff published a request.' }
    if (@(Get-ChildItem -LiteralPath $state -Filter 'update-request.v1.json.*.tmp').Count -ne 0) {
        throw 'Handoff left unpublished temporary requests.'
    }
}
finally {
    Remove-Item -LiteralPath $handoffFixture -Recurse -Force
}


# The periodic updater may be running, but it must not race a staged
# promotion or consume a request before it owns the existing lifecycle mutex.
$guardAst = $runnerAst.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Get-McpV3AutomaticUpdateDeferral'
}, $true)
if ($null -eq $guardAst) { throw 'Automatic update deferral guard is missing.' }
. ([scriptblock]::Create($guardAst.Extent.Text))
& {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ("mcp-updater-guard-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $fixture | Out-Null
    try {
        $requestPath = Join-Path $fixture 'update-request.v1.json'
        $script:guardCandidate = $null
        function Read-McpWindowsExecutionNodeState {
            param($Path)
            return [pscustomobject]@{ active = [pscustomobject]@{ releaseId = '1.1.0-companion.123' }; candidate = $script:guardCandidate }
        }
        if ($null -ne (Get-McpV3AutomaticUpdateDeferral -InstallationRoot $fixture -RequestPath $requestPath)) {
            throw 'Automatic update unexpectedly deferred without a candidate or request.'
        }
        $script:guardCandidate = [pscustomobject]@{ releaseId = '1.1.0-companion.456' }
        if ((Get-McpV3AutomaticUpdateDeferral -InstallationRoot $fixture -RequestPath $requestPath) -ne 'candidate-pending') {
            throw 'Automatic updater may overwrite a staged candidate.'
        }
        $script:guardCandidate = $null
        [IO.File]::WriteAllText($requestPath, '{"fixture":true}')
        if ((Get-McpV3AutomaticUpdateDeferral -InstallationRoot $fixture -RequestPath $requestPath) -ne 'request-pending') {
            throw 'Periodic poll may race a newly queued explicit request.'
        }
        $runnerStart = $updateRunner.IndexOf('$operationMutex = $null')
        if ($runnerStart -lt 0) { throw 'Updater lifecycle mutex guard is missing.' }
        $runnerBlock = [scriptblock]::Create($updateRunner.Substring($runnerStart))
        function Enter-McpWindowsExecutionNodeOperationMutex {
            param($InstallationRoot, [switch]$TryAcquire)
            if (-not $TryAcquire) { throw 'Updater must defer rather than consume a busy request.' }
            return $null
        }
        function Exit-McpWindowsExecutionNodeOperationMutex {
            param($Mutex)
            if ($null -ne $Mutex) { throw 'Busy updater released a mutex it did not own.' }
        }
        $installation = $fixture
        $request = $null
        $receiptStarted = $false
        $terminalReceiptWritten = $false
        $busy = & $runnerBlock | ConvertFrom-Json
        if ($busy.status -ne 'idle' -or $busy.reason -ne 'lifecycle-busy' -or
            [IO.File]::ReadAllText($requestPath) -cne '{"fixture":true}') {
            throw 'Busy lifecycle did not preserve the pending request.'
        }
    }
    finally {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}

# Exercise the real, re-entrant mutex helper in separate PowerShell runspaces.
# Nested staging/cutover can take the same mutex; another thread cannot.
& {
    $common = Read-ProjectFile 'deploy\windows\WindowsExecutionNode.Common.ps1'
    $tokens = $null
    $errors = $null
    $commonAst = [Management.Automation.Language.Parser]::ParseInput($common, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) { throw 'Lifecycle mutex source has syntax errors.' }
    $mutexSource = @($commonAst.FindAll({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
            $node.Name -in @('Enter-McpWindowsExecutionNodeOperationMutex', 'Exit-McpWindowsExecutionNodeOperationMutex')
    }, $true) | ForEach-Object { $_.Extent.Text }) -join [Environment]::NewLine
    . ([scriptblock]::Create($mutexSource))
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ("mcp-mutex-" + [guid]::NewGuid().ToString('N'))
    $first = Enter-McpWindowsExecutionNodeOperationMutex -InstallationRoot $fixture
    $nested = $null
    $other = [powershell]::Create()
    try {
        $nested = Enter-McpWindowsExecutionNodeOperationMutex -InstallationRoot $fixture
        $null = $other.AddScript('param($source,$root); . ([scriptblock]::Create($source)); $m = Enter-McpWindowsExecutionNodeOperationMutex -InstallationRoot $root -TryAcquire; try { $null -eq $m } finally { Exit-McpWindowsExecutionNodeOperationMutex -Mutex $m }').AddArgument($mutexSource).AddArgument($fixture)
        $result = @($other.Invoke())
        if ($other.HadErrors -or $result.Count -ne 1 -or $result[0] -ne $true) {
            throw 'Concurrent updater acquired a mutex held by another runspace.'
        }
    }
    finally {
        $other.Dispose()
        Exit-McpWindowsExecutionNodeOperationMutex -Mutex $nested
        Exit-McpWindowsExecutionNodeOperationMutex -Mutex $first
    }
    $after = Enter-McpWindowsExecutionNodeOperationMutex -InstallationRoot $fixture -TryAcquire
    if ($null -eq $after) { throw 'Lifecycle mutex was not released after nested operations.' }
    Exit-McpWindowsExecutionNodeOperationMutex -Mutex $after
}

# The explicit updater must preserve a candidate for a different release.
& {
    $updater = Read-ProjectFile 'deploy\windows\Update-McpV3Local.ps1'
    $guardStart = $updater.IndexOf('# A queued update must not replace a candidate')
    $guardEnd = $updater.IndexOf('$targetReleaseRoot =', $guardStart)
    if ($guardStart -lt 0 -or $guardEnd -le $guardStart) { throw 'Explicit candidate guard is missing.' }
    $guard = [scriptblock]::Create($updater.Substring($guardStart, $guardEnd - $guardStart))
    $expectedReleaseId = '1.1.0-companion.456'
    $currentState = [pscustomobject]@{ candidate = [pscustomobject]@{ releaseId = '1.1.0-companion.789' } }
    try {
        & $guard
        throw 'A different staged candidate was accepted.'
    }
    catch {
        if ($_.Exception.Message -notmatch 'cannot replace a different staged candidate') { throw }
    }
    if ($currentState.candidate.releaseId -ne '1.1.0-companion.789') { throw 'Different candidate was mutated.' }
    $currentState.candidate.releaseId = $expectedReleaseId
    & $guard
    $currentState.candidate = $null
    & $guard
}


# An already admitted request must never be executed again after a crash.
& {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ("mcp-receipt-replay-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $fixture | Out-Null
    try {
        $installation = $fixture
        $state = $fixture
        $requestPath = Join-Path $fixture 'update-request.v1.json'
        $updatesRoot = Join-Path $fixture 'updates'
        New-Item -ItemType Directory -Path $updatesRoot | Out-Null
        $id = '00000000000040008000000000000001'
        $tag = 'v1.1.0-companion.456'
        $receiptPath = Join-Path $updatesRoot "result-$id.json"
        $requestJson = @{ version = 1; operationId = $id; tag = $tag } | ConvertTo-Json -Compress
        $runnerBlock = [scriptblock]::Create($updateRunner.Substring($updateRunner.IndexOf('$operationMutex = $null')))
        function Enter-McpWindowsExecutionNodeOperationMutex { param($InstallationRoot, [switch]$TryAcquire) return 'fixture-mutex' }
        function Exit-McpWindowsExecutionNodeOperationMutex { param($Mutex) if ($Mutex -ne 'fixture-mutex') { throw 'Invalid fixture mutex.' } }
        function Write-McpV3UpdateResult { param($Value) throw 'Existing receipt must not be rewritten.' }
        $request = $null
        $receiptStarted = $false
        $terminalReceiptWritten = $false
        foreach ($status in @('running', 'failed', 'succeeded')) {
            [IO.File]::WriteAllText($requestPath, $requestJson)
            $receiptJson = @{ version = 1; operationId = $id; tag = $tag; status = $status } | ConvertTo-Json -Compress
            [IO.File]::WriteAllText($receiptPath, $receiptJson)
            if ($status -eq 'running') {
                try {
                    $null = & $runnerBlock
                    throw 'A running receipt was replayed.'
                }
                catch {
                    if ($_.Exception.Message -notmatch 'requires reconciliation') { throw }
                }
                if (-not (Test-Path -LiteralPath $requestPath)) { throw 'Uncertain request was removed.' }
            }
            else {
                $result = & $runnerBlock | ConvertFrom-Json
                if ($result.reason -ne 'request-already-terminal' -or (Test-Path -LiteralPath $requestPath)) {
                    throw 'Terminal request was not reconciled without replay.'
                }
            }
            if ([IO.File]::ReadAllText($receiptPath) -cne $receiptJson) { throw 'Existing receipt was modified.' }
        }
    }
    finally {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}


# Exercise the actual receipt writer without any Scheduled Task effects.
& {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ("mcp-receipt-write-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $fixture | Out-Null
    try {
        $writer = $runnerAst.Find({
            param($node)
            $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Write-McpV3UpdateResult'
        }, $true)
        if ($null -eq $writer) { throw 'Updater receipt writer is missing.' }
        . ([scriptblock]::Create($writer.Extent.Text))
        $script:resultPath = Join-Path $fixture 'result.json'
        Write-McpV3UpdateResult -Value @{ version = 1; status = 'running' }
        if ((Get-Content -LiteralPath $script:resultPath -Raw | ConvertFrom-Json).status -ne 'running') {
            throw 'Admission marker was not persisted.'
        }
        Write-McpV3UpdateResult -Value @{ version = 1; status = 'succeeded' }
        if ((Get-Content -LiteralPath $script:resultPath -Raw | ConvertFrom-Json).status -ne 'succeeded' -or
            @(Get-ChildItem -LiteralPath $fixture).Count -ne 1) {
            throw 'Terminal receipt replacement was not complete.'
        }
    }
    finally {
        $script:resultPath = $null
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}


# The native updater exposes its actual phase by reference, even when it
# refuses before effects. No Execute flag or Scheduled Task is involved.
& {
    $stage = 'updater-bootstrap'
    try {
        $null = & (Join-Path $root 'deploy\windows\Update-McpV3Local.ps1') -DiagnosticStage ([ref]$stage)
        throw 'Ungated updater unexpectedly accepted.'
    }
    catch {
        if ($_.Exception.Message -notmatch 'intentionally gated') { throw }
    }
    if ($stage -ne 'local-update-preflight') { throw 'Updater did not expose its actual failure stage.' }

    $clause = $runnerAst.Find({
        param($node)
        $node -is [Management.Automation.Language.CatchClauseAst] -and
            $node.Body.Extent.Text.Contains('$failureCode = switch ($failureStage)')
    }, $true)
    if ($null -eq $clause) { throw 'Native failure receipt handler is missing.' }
    $body = $clause.Body.Extent.Text
    $failureBlock = [scriptblock]::Create("try { throw 'private diagnostic fixture' } catch $body")
    $receiptStarted = $true
    $terminalReceiptWritten = $false
    $effectCompleted = $false
    $candidateManifestSha256 = $null
    $beforeStateSha256 = $null
    $activeBefore = '1.1.0-companion.123'
    $operationId = '00000000000040008000000000000001'
    $requestedTag = 'v1.1.0-companion.456'
    function Write-McpV3UpdateResult { param($Value) $script:capturedFailure = $Value }
    foreach ($pair in @(
        @{ stage = 'updater-bootstrap'; code = 'UPDATER_BOOTSTRAP_FAILED' },
        @{ stage = 'local-update-preflight'; code = 'LOCAL_UPDATE_PREFLIGHT_FAILED' },
        @{ stage = 'local-prepare'; code = 'LOCAL_PREPARE_FAILED' },
        @{ stage = 'local-cutover'; code = 'LOCAL_CUTOVER_FAILED' }
    )) {
        $failureStage = $pair.stage
        $script:capturedFailure = $null
        try { & $failureBlock }
        catch { if ($_.Exception.Message -ne 'private diagnostic fixture') { throw } }
        if ($null -eq $script:capturedFailure -or $script:capturedFailure.status -ne 'failed' -or
            $script:capturedFailure.failureStage -ne $pair.stage -or $script:capturedFailure.failureCode -ne $pair.code -or
            $script:capturedFailure.recoveryVerified -ne $false -or $script:capturedFailure.error -match 'private diagnostic fixture') {
            throw 'Native failure receipt lost its safe stage/code or exposed raw exception text.'
        }
    }
}

Write-Output 'MCP V3 local lifecycle contracts passed.'
