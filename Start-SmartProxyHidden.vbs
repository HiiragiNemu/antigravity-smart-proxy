' Hidden watchdog for Antigravity Smart Proxy daemon (runs at Windows logon, zero console flash).
' Checks http://127.0.0.1:17897/__status every 15s and (re)starts smart-proxy.mjs only when it is down,
' so Antigravity never stays pointed at a dead proxy port.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "C:\nvm4w\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
scriptPath = baseDir & "\smart-proxy.mjs"

Function ProxyAlive()
  ProxyAlive = False
  On Error Resume Next
  Dim http
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 1500, 1500
  http.Open "GET", "http://127.0.0.1:17897/__status", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then ProxyAlive = True
  End If
  Err.Clear
  On Error GoTo 0
End Function

Do
  If Not ProxyAlive() Then
    sh.Run """" & nodeExe & """ """ & scriptPath & """", 0, False
    WScript.Sleep 3000
  End If
  WScript.Sleep 15000
Loop
