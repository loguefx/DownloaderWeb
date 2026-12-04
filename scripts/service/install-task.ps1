# install-task.ps1 — run the WebVideoDownloader engine as a scheduled task.
#
# Why a scheduled task and not a Windows service:
#   Electron (Chromium) needs a desktop session. A real Windows service runs
#   in Session 0 with no desktop, so the browser-based discovery breaks.
#   The usual setup is a dedicated Windows PC (behind Mullvad) with Windows
#   auto-logon for a local account; the task then starts the engine at logon
#   and restarts it if it crashes.
#
# Usage (PowerShell, as Administrator):
#   .\install-task.ps1                      # defaults: app dir = repo root
#   .\install-task.ps1 -AppDir C:\apps\wvd # explicit app dir
#
#   .\install-task.ps1 -GitPull            # also git pull before each engine start
#
# What it does:
#   - verifies the Electron binary exists in <AppDir>\node_modules\electron
#   - creates task "WebVideoDownloaderEngine":
#       trigger : at logon (for the current user)
#       action  : node scripts\engine-supervisor.js, started with NO window
#                 (run-hidden.vbs). The supervisor runs the engine, restarts
#                 it whenever it exits, keeps its output in
#                 %APPDATA%\webvideodownloader\engine.log (4 x 20 MB) and
#                 writes why it ever stopped to engine-exits.log.
#       policy  : run at highest privileges, one copy only, no time limit
#   - starts it now (if the user is logged in)
#
# Why not Command Prompt: clicking in its window starts a text selection that
# pauses the engine (the plugin then shows it offline although it is
# running), and closing the window or a Windows Update restart stops it.
#
# Remove it with .\uninstall-task.ps1 (also run as Administrator).

param(
  # scripts\service -> the repo root is two levels up (it used to say three:
  # the folder ABOVE the app).
  [string]$AppDir = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
  [string]$TaskName = "WebVideoDownloaderEngine",
  [switch]$GitPull
)

$ErrorActionPreference = "Stop"

# --- admin check -------------------------------------------------------------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Error "Run this script from an elevated (Administrator) PowerShell."
  exit 1
}

if (-not (Test-Path -LiteralPath $AppDir -PathType Container)) {
  Write-Error "App dir not found: $AppDir"
  exit 1
}
$AppDir = (Resolve-Path -LiteralPath $AppDir).Path

# --- locate the Electron binary ---------------------------------------------
$electronExe = Join-Path $AppDir "node_modules\electron\dist\electron.exe"
if (-not (Test-Path -LiteralPath $electronExe)) {
  # Fall back to the path.txt indirection (matches scripts/start.js).
  $pathFile = Join-Path $AppDir "node_modules\electron\path.txt"
  if ((Test-Path $pathFile) -and (Test-Path (Join-Path $AppDir "node_modules\electron\dist"))) {
    $electronExe = Join-Path (Join-Path $AppDir "node_modules\electron\dist") "electron.exe"
  }
}
if (-not (Test-Path -LiteralPath $electronExe)) {
  Write-Error "Electron binary not found under $AppDir\node_modules\electron. Run 'npm install' in $AppDir first (on THIS Windows machine)."
  exit 1
}

# --- log file ----------------------------------------------------------------
$logDir = Join-Path $env:APPDATA "webvideodownloader"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir "engine.log"

# --- node + the supervisor ----------------------------------------------------
$nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe) {
  Write-Error "node.exe not found on PATH. Install Node.js (the same one you use for 'npm install')."
  exit 1
}
$supervisor = Join-Path $AppDir "scripts\engine-supervisor.js"
$hidden = Join-Path $AppDir "scripts\service\run-hidden.vbs"
foreach ($f in @($supervisor, $hidden)) {
  if (-not (Test-Path -LiteralPath $f)) { Write-Error "Missing $f - pull the latest code first."; exit 1 }
}

# --- build the task ------------------------------------------------------------
$vbsArgs = "`"$hidden`" `"$nodeExe`" `"$supervisor`"" + $(if ($GitPull) { " --git-pull" } else { "" })
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument $vbsArgs -WorkingDirectory $AppDir

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERDOMAIN\$env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1)
# No execution time limit (the engine runs indefinitely). Task Scheduler wants
# the ISO form "PT0S"; assigning [TimeSpan]::Zero wrote "00:00:00", which
# Register-ScheduledTask rejects ("incorrectly formatted or out of range").
$settings.ExecutionTimeLimit = "PT0S"

# Runs as you WITHOUT administrator rights ("Limited"). Windows hides mapped
# network drives (the NAS library folders, e.g. A:\Anime) from programs run
# as administrator: with "Highest" the engine saw none of them, every
# finished episode stayed in staging and staging filled up.
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

# Replace any existing task of the same name.
$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Description "WebVideoDownloader headless engine (Jellyfin integration): downloads and places finished video onto the NAS library folders." | Out-Null

Write-Host ""
Write-Host "Task '$TaskName' installed." -ForegroundColor Green
Write-Host "  App dir : $AppDir"
Write-Host "  Log file: $logFile"
Write-Host "  Trigger : at logon for $env:USERNAME (needs Windows auto-logon for unattended use)"
Write-Host "  Stops   : $(Join-Path $logDir 'engine-exits.log') says when and why"
Write-Host ""
Write-Host "Before starting it: close the engine's Command Prompt window if one is still running" -ForegroundColor Yellow
Write-Host "(two engines fight over the port). Also make sure this PC never sleeps:" -ForegroundColor Yellow
Write-Host "  Settings > System > Power > Sleep: Never   (or: powercfg /change standby-timeout-ac 0)" -ForegroundColor Yellow
Write-Host ""

# --- optional: start now -------------------------------------------------------
try {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started now. Check the log with:  Get-Content -Tail 20 -Wait '$logFile'"
} catch {
  Write-Warning "Task registered but not started now: $($_.Exception.Message)"
}
