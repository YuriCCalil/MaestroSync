param(
  [string]$LatestJson = "",
  [string]$ProjectName = "",
  [int]$SelectedCount = 0,
  [string]$OutJson = "",
  [string]$NotifyOnly = "",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if ($DryRun) {
  Write-Output "OK"
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$bg = [System.Drawing.Color]::FromArgb(20, 20, 25)
$panelBg = [System.Drawing.Color]::FromArgb(28, 29, 36)
$fg = [System.Drawing.Color]::FromArgb(236, 238, 244)
$muted = [System.Drawing.Color]::FromArgb(152, 155, 173)
$amber = [System.Drawing.Color]::FromArgb(245, 158, 11)
$cyan = [System.Drawing.Color]::FromArgb(56, 189, 248)
$btnBg = [System.Drawing.Color]::FromArgb(40, 42, 52)

if ($NotifyOnly -ne "") {
  $nForm = New-Object System.Windows.Forms.Form
  $nForm.Text = "MaestroSync — DaVinci Resolve"
  $nForm.Size = New-Object System.Drawing.Size(440, 175)
  $nForm.StartPosition = "CenterScreen"
  $nForm.TopMost = $true
  $nForm.FormBorderStyle = "FixedDialog"
  $nForm.MaximizeBox = $false
  $nForm.MinimizeBox = $false
  $nForm.BackColor = $bg
  $nForm.ForeColor = $fg

  $lbl = New-Object System.Windows.Forms.Label
  $lbl.Location = New-Object System.Drawing.Point(18, 18)
  $lbl.Size = New-Object System.Drawing.Size(390, 72)
  $lbl.Font = New-Object System.Drawing.Font("Segoe UI", 9.5)
  $lbl.Text = $NotifyOnly

  $okBtn = New-Object System.Windows.Forms.Button
  $okBtn.Text = "OK"
  $okBtn.Location = New-Object System.Drawing.Point(318, 100)
  $okBtn.Size = New-Object System.Drawing.Size(90, 30)
  $okBtn.FlatStyle = "Flat"
  $okBtn.BackColor = $amber
  $okBtn.ForeColor = [System.Drawing.Color]::Black
  $okBtn.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
  $okBtn.Add_Click({ $nForm.Close() })

  $nForm.AcceptButton = $okBtn
  $nForm.Controls.AddRange(@($lbl, $okBtn))
  [void]$nForm.ShowDialog()
  exit 0
}

$latest = $null
if ($LatestJson -and (Test-Path $LatestJson)) {
  try {
    $latest = Get-Content -Path $LatestJson -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    $latest = $null
  }
}

$result = @{
  action = "cancel"
  mode = "stacked"
  muteScratch = $true
  reactSegments = $true
}

$form = New-Object System.Windows.Forms.Form
$form.Text = "MaestroSync — DaVinci Resolve Free"
$form.Size = New-Object System.Drawing.Size(510, 405)
$form.StartPosition = "CenterScreen"
$form.TopMost = $true
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.BackColor = $bg
$form.ForeColor = $fg

$titleLbl = New-Object System.Windows.Forms.Label
$titleLbl.Location = New-Object System.Drawing.Point(18, 14)
$titleLbl.Size = New-Object System.Drawing.Size(460, 24)
$titleLbl.Font = New-Object System.Drawing.Font("Segoe UI", 11.5, [System.Drawing.FontStyle]::Bold)
$titleLbl.ForeColor = $amber
$titleLbl.Text = "MaestroSync — Audio Timeline Importer"

$projLbl = New-Object System.Windows.Forms.Label
$projLbl.Location = New-Object System.Drawing.Point(18, 40)
$projLbl.Size = New-Object System.Drawing.Size(460, 18)
$projLbl.Font = New-Object System.Drawing.Font("Segoe UI", 8.5)
$projLbl.ForeColor = $muted
$projLbl.Text = if ($ProjectName) { "Active Resolve Project: $ProjectName" } else { "No active Resolve project detected" }

$infoBox = New-Object System.Windows.Forms.Label
$infoBox.Location = New-Object System.Drawing.Point(18, 66)
$infoBox.Size = New-Object System.Drawing.Size(458, 66)
$infoBox.BackColor = $panelBg
$infoBox.ForeColor = $fg
$infoBox.Padding = New-Object System.Windows.Forms.Padding(10, 8, 10, 8)
$infoBox.Font = New-Object System.Drawing.Font("Segoe UI", 8.5)
if ($latest -and $latest.fcpxmlPath) {
  $infoBox.Text = "Latest Sync: $($latest.timelineName)`r`nMode: $($latest.mode)  |  Clips: $($latest.clipCount)`r`nFile: $($latest.fcpxmlPath)"
} else {
  $infoBox.Text = "No MaestroSync export found yet.`r`nClick 'Open MaestroSync Drop App' below or select 2+ clips in Media Pool."
}

$btnImport = New-Object System.Windows.Forms.Button
$btnImport.Text = "Import Latest Sync into Resolve"
$btnImport.Location = New-Object System.Drawing.Point(18, 142)
$btnImport.Size = New-Object System.Drawing.Size(458, 36)
$btnImport.FlatStyle = "Flat"
$btnImport.BackColor = $amber
$btnImport.ForeColor = [System.Drawing.Color]::Black
$btnImport.Font = New-Object System.Drawing.Font("Segoe UI", 9.5, [System.Drawing.FontStyle]::Bold)
$btnImport.Enabled = ($null -ne $latest -and [bool]$latest.fcpxmlPath)
$btnImport.Add_Click({
  $result.action = "import"
  $form.Close()
})

$divLbl = New-Object System.Windows.Forms.Label
$divLbl.Location = New-Object System.Drawing.Point(18, 190)
$divLbl.Size = New-Object System.Drawing.Size(458, 18)
$divLbl.ForeColor = $muted
$divLbl.Font = New-Object System.Drawing.Font("Segoe UI", 8.5)
$divLbl.Text = "Or Sync Selected Media Pool Clips ($SelectedCount selected):"

$modeLbl = New-Object System.Windows.Forms.Label
$modeLbl.Location = New-Object System.Drawing.Point(18, 216)
$modeLbl.Size = New-Object System.Drawing.Size(95, 22)
$modeLbl.Text = "Output Mode:"

$comboMode = New-Object System.Windows.Forms.ComboBox
$comboMode.Location = New-Object System.Drawing.Point(118, 213)
$comboMode.Size = New-Object System.Drawing.Size(358, 24)
$comboMode.DropDownStyle = "DropDownList"
$comboMode.BackColor = $panelBg
$comboMode.ForeColor = $fg
[void]$comboMode.Items.Add("Stacked Multi-Track Timeline")
[void]$comboMode.Items.Add("Multicam Clip")
$comboMode.SelectedIndex = 0

$chkMute = New-Object System.Windows.Forms.CheckBox
$chkMute.Location = New-Object System.Drawing.Point(18, 246)
$chkMute.Size = New-Object System.Drawing.Size(458, 22)
$chkMute.Checked = $true
$chkMute.Text = "Mute non-master camera scratch audio (-96 dB)"

$chkReact = New-Object System.Windows.Forms.CheckBox
$chkReact.Location = New-Object System.Drawing.Point(18, 270)
$chkReact.Size = New-Object System.Drawing.Size(458, 22)
$chkReact.Checked = $true
$chkReact.Text = "Auto-detect paused / restarted react segments"

$btnSyncSel = New-Object System.Windows.Forms.Button
$btnSyncSel.Text = "Sync Selected Media Pool Clips & Import"
$btnSyncSel.Location = New-Object System.Drawing.Point(18, 300)
$btnSyncSel.Size = New-Object System.Drawing.Size(270, 34)
$btnSyncSel.FlatStyle = "Flat"
$btnSyncSel.BackColor = $btnBg
$btnSyncSel.ForeColor = $cyan
$btnSyncSel.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
$btnSyncSel.Enabled = ($SelectedCount -ge 2)
$btnSyncSel.Add_Click({
  $result.action = "sync_selected"
  $result.mode = if ($comboMode.SelectedIndex -eq 1) { "multicam" } else { "stacked" }
  $result.muteScratch = [bool]$chkMute.Checked
  $result.reactSegments = [bool]$chkReact.Checked
  $form.Close()
})

$btnOpenApp = New-Object System.Windows.Forms.Button
$btnOpenApp.Text = "Open Drop App"
$btnOpenApp.Location = New-Object System.Drawing.Point(296, 300)
$btnOpenApp.Size = New-Object System.Drawing.Size(180, 34)
$btnOpenApp.FlatStyle = "Flat"
$btnOpenApp.BackColor = $btnBg
$btnOpenApp.ForeColor = $fg
$btnOpenApp.Font = New-Object System.Drawing.Font("Segoe UI", 9)
$btnOpenApp.Add_Click({
  $result.action = "open_app"
  $form.Close()
})

if ($btnImport.Enabled) { $form.AcceptButton = $btnImport }
$form.Controls.AddRange(@(
  $titleLbl, $projLbl, $infoBox, $btnImport,
  $divLbl, $modeLbl, $comboMode, $chkMute, $chkReact,
  $btnSyncSel, $btnOpenApp
))
[void]$form.ShowDialog()

if ($OutJson) {
  $json = $result | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($OutJson, $json, [System.Text.UTF8Encoding]::new($false))
}
