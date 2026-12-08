$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BundledNode = Join-Path $RepoRoot "runtime\node.exe"
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
$NodeExe = if (Test-Path $BundledNode) { $BundledNode } elseif ($NodeCmd) { $NodeCmd.Source } else { "node.exe" }

$TargetDir = Join-Path $env:APPDATA "Blackmagic Design\DaVinci Resolve\Support\Fusion\Scripts\Utility"
if (-not (Test-Path $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

$Files = @(
  @{ Src = "resolve-script\MaestroSync.lua"; Dst = "MaestroSync.lua" },
  @{ Src = "resolve-script\MaestroSync_ImportLatest.lua"; Dst = "MaestroSync - Import Latest.lua" }
)

foreach ($entry in $Files) {
  $SourceLua = Join-Path $RepoRoot $entry.Src
  $TargetLua = Join-Path $TargetDir $entry.Dst
  $Content = Get-Content -Path $SourceLua -Raw -Encoding UTF8
  $Content = $Content.Replace("__MAESTRO_SYNC_ROOT__", $RepoRoot)
  $Content = $Content.Replace("__NODE_EXE__", $NodeExe)
  [System.IO.File]::WriteAllText($TargetLua, $Content, [System.Text.UTF8Encoding]::new($false))
  Write-Output "Installed: $TargetLua"
}
