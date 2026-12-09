' Starts the bridge if needed and opens its own app window (a Chromium browser in app mode: no tabs, no address bar).
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = dir
sh.Run """" & dir & "\node.exe"" """ & dir & "\src\index.js""", 0, False
WScript.Sleep 2500
url = "http://127.0.0.1:47821"
size = " --window-size=1120,780"

Function RegValue(key)
  RegValue = ""
  On Error Resume Next
  RegValue = sh.RegRead(key)
  On Error GoTo 0
End Function

Function TryRun(exe)
  TryRun = False
  If exe = "" Then Exit Function
  exe = Replace(exe, """", "")
  If Not fso.FileExists(exe) Then Exit Function
  sh.Run """" & exe & """ --app=" & url & size, 1, False
  TryRun = True
End Function

done = False
names = Array("msedge.exe", "chrome.exe", "brave.exe", "vivaldi.exe", "opera.exe", "Dia.exe")
For Each n In names
  If Not done Then
    p = RegValue("HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\" & n & "\")
    If p = "" Then p = RegValue("HKLM\Software\Microsoft\Windows\CurrentVersion\App Paths\" & n & "\")
    done = TryRun(sh.ExpandEnvironmentStrings(p))
  End If
Next

' The browser set as default (finds Dia and others in unusual folders).
If Not done Then
  progId = RegValue("HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice\ProgId")
  If progId <> "" Then
    cmd = RegValue("HKCR\" & progId & "\shell\open\command\")
    If Left(cmd, 1) = """" Then
      q = InStr(2, cmd, """")
      If q > 0 Then done = TryRun(Mid(cmd, 2, q - 2))
    End If
  End If
End If

If Not done Then sh.Run url
