#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\MaestroSync-v1.0.0-win64-portable"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif

#define MyAppName "MaestroSync"
#define MyAppPublisher "YuriCCalil"
#define MyAppURL "https://github.com/YuriCCalil/MaestroSync"

[Setup]
AppId={{8E9A3F21-4B6C-4D7E-9A1F-5C2E8D4B7A90}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
LicenseFile=..\LICENSE
OutputDir={#OutputDir}
OutputBaseFilename=MaestroSync-Setup-v{#MyAppVersion}-win64
SetupIconFile=..\src\ui\MaestroSync.ico
UninstallDisplayIcon={app}\src\ui\MaestroSync.ico
UninstallDisplayName={#MyAppName}
Compression=lzma2/fast
SolidCompression=no
WizardStyle=modern
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "resolveplugin"; Description: "Install DaVinci Resolve Free / Studio plugin scripts"; GroupDescription: "DaVinci Resolve Integration:"
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "autostart"; Description: "Start MaestroSync minimized to system tray with Windows"; GroupDescription: "Startup:"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#MyAppName}\{#MyAppName}"; Filename: "wscript.exe"; Parameters: """{app}\MaestroSync.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\src\ui\MaestroSync.ico"; Comment: "MaestroSync — DaVinci Resolve Audio Sync & GPU Stabilizer"
Name: "{autoprograms}\{#MyAppName}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "wscript.exe"; Parameters: """{app}\MaestroSync.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\src\ui\MaestroSync.ico"; Comment: "MaestroSync — DaVinci Resolve Audio Sync & GPU Stabilizer"; Tasks: desktopicon

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install-resolve-script.ps1"""; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; StatusMsg: "Installing DaVinci Resolve plugin scripts..."; Tasks: resolveplugin
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -Command ""$s = Join-Path ([Environment]::GetFolderPath('Startup')) 'MaestroSync.vbs'; $t = '{app}\scripts\tray-host.ps1'; $c = 'Set sh = CreateObject(""WScript.Shell"")' + [Environment]::NewLine + 'sh.Run ""powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """"' + $t + '"""" -Minimized"", 0, False' + [Environment]::NewLine; [System.IO.File]::WriteAllText($s, $c)"""; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; StatusMsg: "Enabling Windows startup autorun..."; Tasks: autostart
Filename: "wscript.exe"; Parameters: """{app}\MaestroSync.vbs"""; WorkingDir: "{app}"; Description: "Launch {#MyAppName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -Command ""Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -like '*tray-host.ps1*' -or $_.CommandLine -like '*appServer.js*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}; Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'MaestroSync.vbs') -Force -ErrorAction SilentlyContinue"""; Flags: runhidden waituntilterminated; RunOnceId: "StopMaestroSync"
