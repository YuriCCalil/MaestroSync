@echo off
title Uninstall MaestroSync Shortcuts & Resolve Plugin
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ^
  "$d = [Environment]::GetFolderPath('Desktop'); $p = [Environment]::GetFolderPath('Programs'); $s = [Environment]::GetFolderPath('Startup');" ^
  "Remove-Item (Join-Path $d 'MaestroSync.lnk'),(Join-Path $p 'MaestroSync.lnk'),(Join-Path $s 'MaestroSync.vbs') -Force -ErrorAction SilentlyContinue;" ^
  "$r = Join-Path $env:APPDATA 'Blackmagic Design\DaVinci Resolve\Support\Fusion\Scripts\Utility';" ^
  "Remove-Item (Join-Path $r 'MaestroSync.lua'),(Join-Path $r 'MaestroSync - Import Latest.lua') -Force -ErrorAction SilentlyContinue;" ^
  "Write-Host 'Removed MaestroSync shortcuts, startup autorun, and DaVinci Resolve scripts.' -ForegroundColor Green"
echo.
pause
