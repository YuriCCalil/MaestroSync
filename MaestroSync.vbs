Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
repoRoot = fso.GetParentFolderName(WScript.ScriptFullName)
trayScript = repoRoot & "\scripts\tray-host.ps1"
args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " """ & WScript.Arguments(i) & """"
Next
cmd = "powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & trayScript & """"
If Len(args) > 0 Then
  cmd = cmd & " -Paths" & args
End If
sh.Run cmd, 0, False
