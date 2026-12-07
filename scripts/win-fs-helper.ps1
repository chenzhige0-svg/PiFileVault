#requires -Version 5.1
<#
.SYNOPSIS
  Small Windows filesystem helper for PiFileVault.

.DESCRIPTION
  Two deliberately narrow operations:
    Test-FileLock      - detect an exclusive sharing lock without modifying the file
    Move-ToRecycleBin  - move one explicit file to the Windows Recycle Bin

  The agent's normal deletion path is the sandbox _Trash directory. This script
  never deletes recursively, never expands wildcards, and never accepts relative
  paths.

.EXAMPLE
  powershell -File scripts/win-fs-helper.ps1 Test-FileLock -Path 'D:\PiFileVault\_Inbox_Test\a.zip'
  powershell -File scripts/win-fs-helper.ps1 Move-ToRecycleBin -Path 'D:\PiFileVault\_Trash\old.bin'
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('Test-FileLock', 'Move-ToRecycleBin', 'Help')]
  [string]$Command = 'Help',

  [Parameter()]
  [string]$Path
)

$ErrorActionPreference = 'Stop'

function Write-Result {
  param([hashtable]$Value)
  $Value | ConvertTo-Json -Compress -Depth 4
}

function Assert-AbsoluteFile {
  param([string]$FilePath)

  if ([string]::IsNullOrWhiteSpace($FilePath)) {
    throw 'Path is required.'
  }
  if (-not [System.IO.Path]::IsPathRooted($FilePath)) {
    throw "Path must be absolute: $FilePath"
  }
  if ($FilePath.IndexOfAny([char[]]@('*', '?')) -ge 0) {
    throw 'Wildcards are not allowed.'
  }
}

function Test-FileLock {
  [CmdletBinding()]
  param([Parameter(Mandatory = $true)][string]$FilePath)

  Assert-AbsoluteFile -FilePath $FilePath
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
    Write-Result @{ ok = $true; command = 'Test-FileLock'; path = $FilePath; exists = $false; locked = $false }
    return
  }

  $locked = $false
  $reason = $null
  try {
    $stream = [System.IO.File]::Open(
      $FilePath,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      [System.IO.FileShare]::None
    )
    $stream.Dispose()
  }
  catch [System.IO.IOException] {
    $locked = $true
    $reason = $_.Exception.Message
  }
  catch [System.UnauthorizedAccessException] {
    $locked = $true
    $reason = $_.Exception.Message
  }

  Write-Result @{
    ok     = $true
    command = 'Test-FileLock'
    path   = $FilePath
    exists = $true
    locked = $locked
    reason = $reason
  }
}

function Move-ToRecycleBin {
  [CmdletBinding()]
  param([Parameter(Mandatory = $true)][string]$FilePath)

  Assert-AbsoluteFile -FilePath $FilePath
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
    throw "File does not exist: $FilePath"
  }

  Add-Type -AssemblyName Microsoft.VisualBasic
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(
    $FilePath,
    [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
    [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin
  )

  Write-Result @{ ok = $true; command = 'Move-ToRecycleBin'; path = $FilePath; recycled = $true }
}

function Show-Help {
  Write-Result @{
    ok      = $true
    command = 'Help'
    usage   = @(
      'win-fs-helper.ps1 Test-FileLock -Path <absolute file>',
      'win-fs-helper.ps1 Move-ToRecycleBin -Path <absolute file>'
    )
  }
}

# Only dispatch when the script is executed directly. Dot-sourcing exposes the
# functions without side effects.
if ($MyInvocation.InvocationName -ne '.') {
  try {
    switch ($Command) {
      'Test-FileLock' { Test-FileLock -FilePath $Path }
      'Move-ToRecycleBin' { Move-ToRecycleBin -FilePath $Path }
      default { Show-Help }
    }
    exit 0
  }
  catch {
    Write-Result @{ ok = $false; command = $Command; error = $_.Exception.Message }
    exit 1
  }
}
