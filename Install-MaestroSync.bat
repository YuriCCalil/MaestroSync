@echo off
title MaestroSync Installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-standalone.ps1" %*
echo.
pause
