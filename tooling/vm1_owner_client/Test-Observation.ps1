#requires -Version 7.4
$ErrorActionPreference = 'Stop'
Add-Type -Path @(
    (Join-Path $PSScriptRoot 'FirstOwnerObservation.cs'),
    (Join-Path $PSScriptRoot 'FirstOwnerHandoff.cs'),
    (Join-Path $PSScriptRoot 'FirstOwnerObservationTests.cs')
)
$count = [FirstOwnerObservationTests]::Run()
Write-Output "$count in-memory observation cases passed"
