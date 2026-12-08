import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function getResolveScriptInstallPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(
    appData,
    'Blackmagic Design',
    'DaVinci Resolve',
    'Support',
    'Fusion',
    'Scripts',
    'Utility',
    'MaestroSync.lua'
  );
}

async function runPowerShellSta(scriptText) {
  const encoded = Buffer.from(scriptText, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { timeout: 120000 }
  );
  return stdout.trim();
}

export async function pickNativeFiles() {
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = "Select Camera, Screen, Song & Audio Files"
$dlg.Multiselect = $true
$dlg.Filter = "Media Files|*.mp4;*.mov;*.mkv;*.avi;*.mxf;*.webm;*.m4v;*.mts;*.wav;*.mp3;*.aac;*.m4a;*.flac;*.ogg;*.opus|All Files|*.*"
$res = $dlg.ShowDialog()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  $dlg.FileNames | ConvertTo-Json -Compress
} else {
  "[]"
}
`;
  const out = await runPowerShellSta(ps);
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export async function pickNativeFolder() {
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = "Select Shoot Folder with Cameras, Screen Capture & Audio"
$res = $dlg.ShowDialog()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  $dlg.SelectedPath
}
`;
  const out = await runPowerShellSta(ps);
  return out || null;
}

export function launchNativeDropPad(scriptsDir, port) {
  const padScript = path.join(scriptsDir, 'drop-pad.ps1');
  spawn(
    'powershell.exe',
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', padScript, '-Port', String(port)],
    { detached: true, stdio: 'ignore', windowsHide: false }
  ).unref();
}

export function revealInExplorer(filePath) {
  spawn('explorer.exe', [`/select,${path.resolve(filePath)}`], {
    detached: true,
    stdio: 'ignore'
  }).unref();
}

export async function runResolveScriptInstaller(scriptsDir) {
  const installer = path.join(scriptsDir, 'install-resolve-script.ps1');
  const { stdout, stderr } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer],
    { timeout: 15000 }
  );
  return (stdout || stderr || '').trim();
}
