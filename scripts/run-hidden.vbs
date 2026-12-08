Set shell = CreateObject("WScript.Shell")
Dim args(), i, a
If WScript.Arguments.Count = 0 Then WScript.Quit 1
ReDim args(WScript.Arguments.Count - 1)
For i = 0 To WScript.Arguments.Count - 1
  a = WScript.Arguments(i)
  If InStr(a, " ") > 0 Or InStr(a, "&") > 0 Or InStr(a, "(") > 0 Or a = "" Then
    args(i) = """" & a & """"
  Else
    args(i) = a
  End If
Next
Dim cmd, rc
cmd = Join(args, " ")
rc = shell.Run(cmd, 0, True)
WScript.Quit rc
