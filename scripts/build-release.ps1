param(
  [string]$Version = "",
  [switch]$Lite,
  [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Pkg = Get-Content (Join-Path $RepoRoot "package.json") -Raw | ConvertFrom-Json
if (-not $Version) { $Version = $Pkg.version }

$DistDir = Join-Path $RepoRoot "dist"
$StageName = if ($Lite) { "MaestroSync-v$Version-win64-lite" } else { "MaestroSync-v$Version-win64-portable" }
$StageDir = Join-Path $DistDir $StageName
$ZipPath = Join-Path $DistDir "$StageName.zip"

Write-Host "=== Building $StageName ===" -ForegroundColor Cyan

# 1. Ensure fresh 9-DPI MaestroSync.ico + PNG icons
& (Join-Path $PSScriptRoot "generate-icon.ps1")

# 2. Clean staging folder
if (Test-Path $StageDir) { Remove-Item $StageDir -Recurse -Force }
if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

# 3. Copy core application files
foreach ($dir in @("src", "scripts", "resolve-script")) {
  Copy-Item (Join-Path $RepoRoot $dir) (Join-Path $StageDir $dir) -Recurse -Force
}
foreach ($file in @("package.json", "package-lock.json", "README.md", "LICENSE", "ARCHITECTURE.md", "MaestroSync.vbs", "Install-MaestroSync.bat", "Uninstall-MaestroSync.bat")) {
  $srcFile = Join-Path $RepoRoot $file
  if (Test-Path $srcFile) {
    Copy-Item $srcFile (Join-Path $StageDir $file) -Force
  }
}

# 4. Copy onnxruntime-node (DirectML GPU YOLOv8n subject detector) + models
if (Test-Path (Join-Path $RepoRoot "node_modules")) {
  Copy-Item (Join-Path $RepoRoot "node_modules") (Join-Path $StageDir "node_modules") -Recurse -Force
}
if (Test-Path (Join-Path $RepoRoot "tools\models")) {
  New-Item -ItemType Directory -Path (Join-Path $StageDir "tools") -Force | Out-Null
  Copy-Item (Join-Path $RepoRoot "tools\models") (Join-Path $StageDir "tools\models") -Recurse -Force
}

if (-not $Lite) {
  # 5. Bundle standalone Node.js runtime (zero-install for end users!)
  $nodeSrc = (Get-Command node -ErrorAction Stop).Source
  $rtDir = Join-Path $StageDir "runtime"
  New-Item -ItemType Directory -Path $rtDir -Force | Out-Null
  Copy-Item $nodeSrc (Join-Path $rtDir "node.exe") -Force
  Write-Host "Bundled runtime\node.exe" -ForegroundColor Green

  # 6. Bundle FFmpeg + FFprobe binaries
  $ffCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
  $fpCmd = Get-Command ffprobe -ErrorAction SilentlyContinue
  if ($ffCmd -and $fpCmd) {
    $ffDir = Join-Path $StageDir "tools\ffmpeg"
    New-Item -ItemType Directory -Path $ffDir -Force | Out-Null
    Copy-Item $ffCmd.Source (Join-Path $ffDir "ffmpeg.exe") -Force
    Copy-Item $fpCmd.Source (Join-Path $ffDir "ffprobe.exe") -Force
    Write-Host "Bundled tools\ffmpeg\ffmpeg.exe + ffprobe.exe" -ForegroundColor Green
  }

  # 7. Bundle portable Gyroflow GPU stabilizer
  if (Test-Path (Join-Path $RepoRoot "tools\gyroflow")) {
    Copy-Item (Join-Path $RepoRoot "tools\gyroflow") (Join-Path $StageDir "tools\gyroflow") -Recurse -Force
    Write-Host "Bundled tools\gyroflow (Gyroflow GPU stabilizer)" -ForegroundColor Green
  }
}

# 8. Create GitHub Releases ZIP archive
Write-Host "Compressing $ZipPath ..." -ForegroundColor Yellow
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($StageDir, $ZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $true)

function Get-Sha256Hex([string]$FilePath) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fsHash = [System.IO.File]::OpenRead($FilePath)
  try {
    $hashBytes = $sha.ComputeHash($fsHash)
    return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLower()
  } finally {
    $fsHash.Dispose()
    $sha.Dispose()
  }
}

$sums = @()
$zipHash = Get-Sha256Hex $ZipPath
$sums += "$zipHash  $(Split-Path $ZipPath -Leaf)"
$zipSizeMB = [Math]::Round((Get-Item $ZipPath).Length / 1MB, 1)

# 9. Build All-in-One Windows Setup EXE via Inno Setup 6 (if available and not -Lite)
$ExePath = $null
$exeSizeMB = 0
if (-not $Lite -and -not $SkipInstaller) {
  $isccCandidates = @(
    "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "C:\Program Files\Inno Setup 6\ISCC.exe"
  )
  $iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $iscc) {
    $cmd = Get-Command iscc -ErrorAction SilentlyContinue
    if ($cmd) { $iscc = $cmd.Source }
  }
  $issFile = Join-Path $PSScriptRoot "MaestroSync.iss"
  if ($iscc -and (Test-Path $issFile)) {
    Write-Host "Compiling All-in-One Windows Installer via Inno Setup..." -ForegroundColor Yellow
    & $iscc "/DMyAppVersion=$Version" "/DSourceDir=$StageDir" "/DOutputDir=$DistDir" $issFile
    if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE" }
    $ExePath = Join-Path $DistDir "MaestroSync-Setup-v$Version-win64.exe"
    if (Test-Path $ExePath) {
      $exeHash = Get-Sha256Hex $ExePath
      $sums = @("$exeHash  $(Split-Path $ExePath -Leaf)") + $sums
      $exeSizeMB = [Math]::Round((Get-Item $ExePath).Length / 1MB, 1)
    }
  } else {
    Write-Warning "Inno Setup (ISCC.exe) not found — skipping Setup EXE build."
  }
}

$shaFile = Join-Path $DistDir "SHA256SUMS.txt"
$sums | Set-Content $shaFile -Encoding ASCII

# Remove uncompressed staging folder so dist/ stays clean with release artifacts + SHA256SUMS.txt
Remove-Item $StageDir -Recurse -Force

Write-Host "`nRELEASE READY:" -ForegroundColor Green
if ($ExePath -and (Test-Path $ExePath)) {
  Write-Host "  SETUP  : $ExePath ($exeSizeMB MB)"
}
Write-Host "  ZIP    : $ZipPath ($zipSizeMB MB)"
Write-Host "  SUMS   : $shaFile"
