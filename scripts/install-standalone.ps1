param(
  [switch]$AutoStart,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$IconPath = Join-Path $RepoRoot "src\ui\MaestroSync.ico"
$TrayScript = Join-Path $RepoRoot "scripts\tray-host.ps1"
$LauncherVbs = Join-Path $RepoRoot "MaestroSync.vbs"

Write-Host "=== MaestroSync Windows Standalone & DaVinci Resolve Installer ===" -ForegroundColor Cyan

# 1. Generate HiDPI 9-size icon if missing
if (-not (Test-Path $IconPath)) {
  & (Join-Path $PSScriptRoot "generate-icon.ps1")
}

# 2. Check Node.js & FFmpeg availability (bundled or system PATH)
$BundledNode = Join-Path $RepoRoot "runtime\node.exe"
$NodeOk = (Test-Path $BundledNode) -or [bool](Get-Command node -ErrorAction SilentlyContinue)
$BundledFfmpeg = Join-Path $RepoRoot "tools\ffmpeg\ffmpeg.exe"
$FfmpegOk = (Test-Path $BundledFfmpeg) -or [bool](Get-Command ffmpeg -ErrorAction SilentlyContinue)

if (-not $NodeOk) {
  Write-Warning "Node.js not found! Install Node.js 20+ (winget install OpenJS.NodeJS.LTS) or use the full portable release ZIP."
}
if (-not $FfmpegOk) {
  Write-Warning "FFmpeg not found! Install FFmpeg (winget install Gyan.FFmpeg) or use the full portable release ZIP."
}

# 3. Install DaVinci Resolve Free / Studio Utility scripts
& (Join-Path $PSScriptRoot "install-resolve-script.ps1")

# 4. Create Desktop & Start Menu shortcuts pointing to silent MaestroSync.vbs with HiDPI icon
$wsh = New-Object -ComObject WScript.Shell
$targets = @(
  (Join-Path ([Environment]::GetFolderPath("Desktop")) "MaestroSync.lnk"),
  (Join-Path ([Environment]::GetFolderPath("Programs")) "MaestroSync.lnk")
)
foreach ($lnkPath in $targets) {
  $sc = $wsh.CreateShortcut($lnkPath)
  $sc.TargetPath = "wscript.exe"
  $sc.Arguments = "`"$LauncherVbs`""
  $sc.WorkingDirectory = $RepoRoot
  $sc.Description = "MaestroSync — DaVinci Resolve Audio Sync & GPU Stabilizer"
  if (Test-Path $IconPath) { $sc.IconLocation = "$IconPath,0" }
  $sc.Save()
  Write-Host "Shortcut created: $lnkPath" -ForegroundColor Green
}

# 5. Optional silent minimized Startup autorun
if ($AutoStart) {
  $StartupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "MaestroSync.vbs"
  $vbs = "Set sh = CreateObject(`"WScript.Shell`")`r`nsh.Run `"powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"`"$TrayScript`"`" -Minimized`", 0, False`r`n"
  [System.IO.File]::WriteAllText($StartupVbs, $vbs)
  Write-Host "Startup autorun enabled (minimized to tray): $StartupVbs" -ForegroundColor Green
}

Write-Host "`nMaestroSync installation complete!" -ForegroundColor Cyan
Write-Host "In DaVinci Resolve: Workspace -> Scripts -> MaestroSync (or MaestroSync - Import Latest)" -ForegroundColor Yellow

if (-not $NoLaunch) {
  Start-Process "wscript.exe" -ArgumentList "`"$LauncherVbs`""
}
