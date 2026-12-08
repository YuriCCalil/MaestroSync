param(
  [int]$Port = 47891,
  [string[]]$Paths = @()
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ServerScript = Join-Path $RepoRoot "src\server\appServer.js"

function Test-PortOpen {
  param([int]$TargetPort)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect("127.0.0.1", $TargetPort, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($iar)
      $client.Close()
      return $true
    }
    $client.Close()
    return $false
  } catch {
    return $false
  }
}

if (-not (Test-PortOpen -TargetPort $Port)) {
  Start-Process -FilePath "node.exe" -ArgumentList @("`"$ServerScript`"") -WorkingDirectory $RepoRoot -WindowStyle Hidden
  for ($i = 0; $i -lt 30; $i++) {
    if (Test-PortOpen -TargetPort $Port) { break }
    Start-Sleep -Milliseconds 150
  }
}

if ($Paths -and $Paths.Count -gt 0) {
  try {
    $payload = @{ paths = $Paths } | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/add-paths" -Method Post -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 20 | Out-Null
  } catch {
    Write-Warning "Failed to forward paths: $($_.Exception.Message)"
  }
}

$Url = "http://127.0.0.1:$Port"
$Edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
$Chrome = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"

if (Test-Path $Edge) {
  Start-Process -FilePath $Edge -ArgumentList "--app=$Url"
} elseif (Test-Path $Chrome) {
  Start-Process -FilePath $Chrome -ArgumentList "--app=$Url"
} else {
  Start-Process $Url
}
