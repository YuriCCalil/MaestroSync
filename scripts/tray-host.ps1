param(
  [int]$Port = 47891,
  [switch]$Minimized,
  [string[]]$Paths = @()
)

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ServerScript = Join-Path $RepoRoot "src\server\appServer.js"
$IconPath = Join-Path $RepoRoot "src\ui\MaestroSync.ico"
$Url = "http://127.0.0.1:$Port"

# Prefer bundled standalone runtimes when present (portable GitHub release ZIP)
$BundledNode = Join-Path $RepoRoot "runtime\node.exe"
$NodeExe = if (Test-Path $BundledNode) { $BundledNode } else { "node.exe" }
$BundledFfmpegDir = Join-Path $RepoRoot "tools\ffmpeg"
if (Test-Path $BundledFfmpegDir) {
  $env:PATH = "$BundledFfmpegDir;$env:PATH"
}

function Test-PortOpen {
  param([int]$TargetPort)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect("127.0.0.1", $TargetPort, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(200, $false)
    if ($ok -and $client.Connected) { $client.EndConnect($iar); $client.Close(); return $true }
    $client.Close()
    return $false
  } catch { return $false }
}

function Open-AppWindow {
  $Edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
  $Chrome = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
  if (Test-Path $Edge) {
    Start-Process -FilePath $Edge -ArgumentList "--app=$Url"
  } elseif (Test-Path $Chrome) {
    Start-Process -FilePath $Chrome -ArgumentList "--app=$Url"
  } else {
    Start-Process $Url
  }
}

# Single-instance guard: if tray host is already running, just forward paths & open window
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\MaestroSyncTrayHost_$Port", [ref]$createdNew)
if (-not $createdNew) {
  if ($Paths -and $Paths.Count -gt 0) {
    try {
      $payload = @{ paths = $Paths } | ConvertTo-Json -Compress
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
      Invoke-RestMethod -Uri "$Url/api/add-paths" -Method Post -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 10 | Out-Null
    } catch {}
  }
  if (-not $Minimized) { Open-AppWindow }
  exit 0
}

# Win32 helpers for persistent HiDPI HICON handles on Chromium --app windows
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class MaestroWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr LoadImage(IntPtr hInst, string lpszName, uint uType, int cx, int cy, uint fuLoad);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);

  public const uint IMAGE_ICON = 1;
  public const uint LR_LOADFROMFILE = 0x0010;
  public const uint WM_SETICON = 0x0080;
  public const uint WM_GETICON = 0x007F;
  public const int SM_CXICON = 11;
  public const int SM_CXSMICON = 49;

  public static void ApplyIconToAppWindows(IntPtr hBig, IntPtr hSmall) {
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString();
      if (title.Contains("MaestroSync")) {
        if (hBig != IntPtr.Zero && SendMessage(hWnd, WM_GETICON, (IntPtr)1, IntPtr.Zero) != hBig) {
          SendMessage(hWnd, WM_SETICON, (IntPtr)1, hBig);
        }
        if (hSmall != IntPtr.Zero && SendMessage(hWnd, WM_GETICON, (IntPtr)0, IntPtr.Zero) != hSmall) {
          SendMessage(hWnd, WM_SETICON, (IntPtr)0, hSmall);
        }
      }
      return true;
    }, IntPtr.Zero);
  }
}
"@

$bigPx = [Math]::Max(64, [MaestroWin32]::GetSystemMetrics([MaestroWin32]::SM_CXICON))
$smPx = [Math]::Max(16, [MaestroWin32]::GetSystemMetrics([MaestroWin32]::SM_CXSMICON))
$script:hBigIcon = [IntPtr]::Zero
$script:hSmallIcon = [IntPtr]::Zero
if (Test-Path $IconPath) {
  $script:hBigIcon = [MaestroWin32]::LoadImage([IntPtr]::Zero, $IconPath, [MaestroWin32]::IMAGE_ICON, $bigPx, $bigPx, [MaestroWin32]::LR_LOADFROMFILE)
  $script:hSmallIcon = [MaestroWin32]::LoadImage([IntPtr]::Zero, $IconPath, [MaestroWin32]::IMAGE_ICON, $smPx, $smPx, [MaestroWin32]::LR_LOADFROMFILE)
}

$script:nodeProc = $null

function Start-MaestroServer {
  if (Test-PortOpen -TargetPort $Port) { return }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $NodeExe
  $psi.Arguments = "`"$ServerScript`""
  $psi.WorkingDirectory = $RepoRoot
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables["MAESTRO_SYNC_PORT"] = "$Port"
  $script:nodeProc = [System.Diagnostics.Process]::Start($psi)
  for ($i = 0; $i -lt 40; $i++) {
    if (Test-PortOpen -TargetPort $Port) { break }
    Start-Sleep -Milliseconds 125
  }
}

function Stop-MaestroServer {
  if ($script:nodeProc -and -not $script:nodeProc.HasExited) {
    try { $script:nodeProc.Kill() } catch {}
    $script:nodeProc = $null
  }
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($conn) {
    $conn | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  }
  for ($i = 0; $i -lt 25; $i++) {
    if (-not (Test-PortOpen -TargetPort $Port)) { break }
    Start-Sleep -Milliseconds 100
  }
}

Start-MaestroServer

if ($Paths -and $Paths.Count -gt 0) {
  try {
    $payload = @{ paths = $Paths } | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    Invoke-RestMethod -Uri "$Url/api/add-paths" -Method Post -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 15 | Out-Null
  } catch {}
}

# Build crisp native-DPI NotifyIcon
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Text = "MaestroSync — DaVinci Resolve Audio Sync"
if (Test-Path $IconPath) {
  $traySize = [System.Windows.Forms.SystemInformation]::SmallIconSize
  $tray.Icon = New-Object System.Drawing.Icon($IconPath, $traySize)
} else {
  $tray.Icon = [System.Drawing.SystemIcons]::Application
}
$tray.Visible = $true

$StartupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "MaestroSync.vbs"

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$itemOpen = $menu.Items.Add("Open MaestroSync")
$itemDrop = $menu.Items.Add("Open Native Drop Pad")
$menu.Items.Add("-") | Out-Null
$itemInstallResolve = $menu.Items.Add("Install DaVinci Resolve Plugin")
$itemAutoStart = New-Object System.Windows.Forms.ToolStripMenuItem("Start with Windows (Minimized)")
$itemAutoStart.Checked = (Test-Path $StartupVbs)
$menu.Items.Add($itemAutoStart) | Out-Null
$menu.Items.Add("-") | Out-Null
$itemRestart = $menu.Items.Add("Restart Service")
$itemQuit = $menu.Items.Add("Quit MaestroSync")
$tray.ContextMenuStrip = $menu

$itemOpen.Add_Click({ Open-AppWindow })
$tray.Add_DoubleClick({ Open-AppWindow })

$itemDrop.Add_Click({
  $pad = Join-Path $RepoRoot "scripts\drop-pad.ps1"
  Start-Process "powershell.exe" -ArgumentList @("-NoProfile","-STA","-ExecutionPolicy","Bypass","-File","`"$pad`"","-Port","$Port")
})

$itemInstallResolve.Add_Click({
  $inst = Join-Path $RepoRoot "scripts\install-resolve-script.ps1"
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $inst | Out-Null
  $tray.ShowBalloonTip(2500, "MaestroSync", "DaVinci Resolve scripts installed under Workspace -> Scripts.", [System.Windows.Forms.ToolTipIcon]::Info)
})

$itemAutoStart.Add_Click({
  if (Test-Path $StartupVbs) {
    Remove-Item $StartupVbs -Force -ErrorAction SilentlyContinue
    $itemAutoStart.Checked = $false
  } else {
    $trayScript = Join-Path $RepoRoot "scripts\tray-host.ps1"
    $vbs = "Set sh = CreateObject(`"WScript.Shell`")`r`nsh.Run `"powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"`"$trayScript`"`" -Minimized`", 0, False`r`n"
    [System.IO.File]::WriteAllText($StartupVbs, $vbs)
    $itemAutoStart.Checked = $true
  }
})

$itemRestart.Add_Click({
  Stop-MaestroServer
  Start-MaestroServer
  $tray.ShowBalloonTip(2500, "MaestroSync", "Service restarted cleanly on port $Port.", [System.Windows.Forms.ToolTipIcon]::Info)
})

# Low-overhead watchdog timer (zero HTTP polling: checks $nodeProc.HasExited + enforces HiDPI window icon)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2500
$timer.Add_Tick({
  if ($script:nodeProc -and $script:nodeProc.HasExited) {
    Start-MaestroServer
  }
  if ($script:hBigIcon -ne [IntPtr]::Zero) {
    [MaestroWin32]::ApplyIconToAppWindows($script:hBigIcon, $script:hSmallIcon)
  }
})
$timer.Start()

$itemQuit.Add_Click({
  $timer.Stop()
  $tray.Visible = $false
  $tray.Dispose()
  Stop-MaestroServer
  if ($script:hBigIcon -ne [IntPtr]::Zero) { [MaestroWin32]::DestroyIcon($script:hBigIcon) | Out-Null }
  if ($script:hSmallIcon -ne [IntPtr]::Zero) { [MaestroWin32]::DestroyIcon($script:hSmallIcon) | Out-Null }
  $mutex.ReleaseMutex()
  $mutex.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

if (-not $Minimized) {
  Open-AppWindow
}

[System.Windows.Forms.Application]::Run()
