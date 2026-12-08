param(
  [int]$Port = 47891
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = "MaestroSync Drop Pad"
$form.Size = New-Object System.Drawing.Size(340, 210)
$form.StartPosition = "Manual"
$form.Location = New-Object System.Drawing.Point(40, 40)
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(22, 22, 28)
$form.ForeColor = [System.Drawing.Color]::FromArgb(236, 238, 244)
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
$form.AllowDrop = $true

$panel = New-Object System.Windows.Forms.Panel
$panel.Dock = [System.Windows.Forms.DockStyle]::Fill
$panel.Padding = New-Object System.Windows.Forms.Padding(14)
$panel.AllowDrop = $true

$label = New-Object System.Windows.Forms.Label
$label.Dock = [System.Windows.Forms.DockStyle]::Fill
$label.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$label.Font = New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)
$label.Text = "DROP SHOOT FILES OR FOLDERS HERE`r`n`r`n(Static Cam, Screen Capture, Mobile, Mic, Songs)`r`nZero-copy direct path capture"
$label.AllowDrop = $true

$status = New-Object System.Windows.Forms.Label
$status.Dock = [System.Windows.Forms.DockStyle]::Bottom
$status.Height = 26
$status.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$status.ForeColor = [System.Drawing.Color]::FromArgb(56, 189, 248)
$status.Text = "Ready — listening on port $Port"

$panel.Controls.Add($label)
$panel.Controls.Add($status)
$form.Controls.Add($panel)

$onDragEnter = {
  param($sender, $e)
  if ($e.Data.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) {
    $e.Effect = [System.Windows.Forms.DragDropEffects]::Copy
    $form.BackColor = [System.Drawing.Color]::FromArgb(22, 46, 62)
  } else {
    $e.Effect = [System.Windows.Forms.DragDropEffects]::None
  }
}

$onDragLeave = {
  $form.BackColor = [System.Drawing.Color]::FromArgb(22, 22, 28)
}

$onDragDrop = {
  param($sender, $e)
  $form.BackColor = [System.Drawing.Color]::FromArgb(22, 22, 28)
  if (-not $e.Data.GetDataPresent([System.Windows.Forms.DataFormats]::FileDrop)) { return }
  $files = @($e.Data.GetData([System.Windows.Forms.DataFormats]::FileDrop))
  if ($files.Count -eq 0) { return }

  $status.Text = "Adding $($files.Count) dropped item(s)..."
  try {
    $payload = @{ paths = $files } | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/add-paths" -Method Post -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 15
    $addedCount = if ($resp.added) { $resp.added.Count } else { 0 }
    $status.Text = "Added $addedCount media file(s) to MaestroSync!"
  } catch {
    $status.Text = "Error: $($_.Exception.Message)"
  }
}

foreach ($ctrl in @($form, $panel, $label)) {
  $ctrl.Add_DragEnter($onDragEnter)
  $ctrl.Add_DragLeave($onDragLeave)
  $ctrl.Add_DragDrop($onDragDrop)
}

[void]$form.ShowDialog()
