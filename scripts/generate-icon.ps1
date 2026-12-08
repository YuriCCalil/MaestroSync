Add-Type -AssemblyName System.Drawing

$UiDir = Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..")).Path "src\ui"

function New-WaveBitmap {
  param([int]$Size)
  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  # Rounded dark badge background
  $pad = [Math]::Max(1, [int]($Size * 0.04))
  $diam = [Math]::Max(4, [int]($Size * 0.22))
  $rect = New-Object System.Drawing.Rectangle($pad, $pad, ($Size - $pad * 2), ($Size - $pad * 2))
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc($rect.X, $rect.Y, $diam, $diam, 180, 90)
  $path.AddArc($rect.Right - $diam, $rect.Y, $diam, $diam, 270, 90)
  $path.AddArc($rect.Right - $diam, $rect.Bottom - $diam, $diam, $diam, 0, 90)
  $path.AddArc($rect.X, $rect.Bottom - $diam, $diam, $diam, 90, 90)
  $path.CloseFigure()
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 18, 20, 28))
  $g.FillPath($bgBrush, $path)
  $bgBrush.Dispose()
  $path.Dispose()

  $bars = @(
    @{ x = 0.14; y = 0.36; h = 0.28; c = [System.Drawing.Color]::FromArgb(245, 158, 11) },
    @{ x = 0.30; y = 0.21; h = 0.58; c = [System.Drawing.Color]::FromArgb(251, 191, 36) },
    @{ x = 0.46; y = 0.13; h = 0.74; c = [System.Drawing.Color]::FromArgb(56, 189, 248) },
    @{ x = 0.62; y = 0.26; h = 0.48; c = [System.Drawing.Color]::FromArgb(34, 211, 238) },
    @{ x = 0.78; y = 0.34; h = 0.32; c = [System.Drawing.Color]::FromArgb(245, 158, 11) }
  )
  $w = [Math]::Max(2, [int][Math]::Round($Size * 0.10))
  foreach ($b in $bars) {
    $brush = New-Object System.Drawing.SolidBrush($b.c)
    $rx = [int][Math]::Round($Size * $b.x)
    $ry = [int][Math]::Round($Size * $b.y)
    $rh = [Math]::Max(2, [int][Math]::Round($Size * $b.h))
    $g.FillRectangle($brush, $rx, $ry, $w, $rh)
    $brush.Dispose()
  }
  $g.Dispose()
  return $bmp
}

function Write-MultiDpiIco {
  param([string]$OutPath, [int[]]$Sizes)
  $pngEntries = @()
  foreach ($sz in $Sizes) {
    $bmp = New-WaveBitmap -Size $sz
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $pngEntries += @{ Size = $sz; Bytes = $ms.ToArray() }
    $ms.Dispose()
  }

  $fs = [System.IO.File]::Create($OutPath)
  $bw = New-Object System.IO.BinaryWriter($fs)
  # ICONDIR header (6 bytes)
  $bw.Write([UInt16]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]$pngEntries.Count)

  $offset = 6 + (16 * $pngEntries.Count)
  foreach ($e in $pngEntries) {
    $dimByte = if ($e.Size -ge 256) { [byte]0 } else { [byte]$e.Size }
    $bw.Write($dimByte)            # width
    $bw.Write($dimByte)            # height
    $bw.Write([byte]0)             # color count
    $bw.Write([byte]0)             # reserved
    $bw.Write([UInt16]1)           # planes
    $bw.Write([UInt16]32)          # bpp
    $bw.Write([UInt32]$e.Bytes.Length)
    $bw.Write([UInt32]$offset)
    $offset += $e.Bytes.Length
  }
  foreach ($e in $pngEntries) {
    $bw.Write($e.Bytes)
  }
  $bw.Dispose()
  $fs.Dispose()
}

$bmp256 = New-WaveBitmap -Size 256
$bmp256.Save((Join-Path $UiDir "icon-256.png"), [System.Drawing.Imaging.ImageFormat]::Png)
$bmp256.Dispose()

$bmp32 = New-WaveBitmap -Size 32
$bmp32.Save((Join-Path $UiDir "icon-32.png"), [System.Drawing.Imaging.ImageFormat]::Png)
$bmp32.Dispose()

# All 9 Windows DPI sizes for crisp taskbar, Alt+Tab, Start Menu, and System Tray icons
Write-MultiDpiIco -OutPath (Join-Path $UiDir "MaestroSync.ico") -Sizes @(16, 20, 24, 32, 40, 48, 64, 128, 256)
Write-Output "Generated icon-256.png, icon-32.png, and 9-DPI MaestroSync.ico"
