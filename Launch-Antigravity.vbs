' Zero-flash wrapper launcher for Google Antigravity with automatic WireGuard <-> Clash Verge routing.
' Ensures local smart proxy watchdog (127.0.0.1:17897) is running, injects process-scoped proxy env vars
' ONLY for Antigravity.exe and its child language_server.exe, and launches Antigravity cleanly.

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)

Function ProxyReady()
  ProxyReady = False
  On Error Resume Next
  Dim http
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 200, 200, 200, 200
  http.Open "GET", "http://127.0.0.1:17897/__status", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then ProxyReady = True
  End If
  Err.Clear
  On Error GoTo 0
End Function

' 1. Ensure smart-proxy watchdog + daemon is running on 127.0.0.1:17897
If Not ProxyReady() Then
  wscriptExe = sh.ExpandEnvironmentStrings("%SystemRoot%\System32\wscript.exe")
  watchdogVbs = baseDir & "\Start-SmartProxyHidden.vbs"
  If fso.FileExists(watchdogVbs) Then
    sh.Run """" & wscriptExe & """ //nologo """ & watchdogVbs & """", 0, False
  Else
    nodeExe = "C:\Program Files\nodejs\node.exe"
    If Not fso.FileExists(nodeExe) Then nodeExe = "C:\nvm4w\nodejs\node.exe"
    If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
    sh.Run """" & nodeExe & """ """ & baseDir & "\smart-proxy.mjs""", 0, False
  End If
  For i = 1 To 12
    If ProxyReady() Then Exit For
    WScript.Sleep 150
  Next
End If

' 2. Inject proxy env vars ONLY into this child Antigravity process tree (never pollutes system env!)
Set env = sh.Environment("Process")
proxyUrl = "http://127.0.0.1:17897"
noProxy = "localhost,127.0.0.1,::1,[::1],*.local"
env("HTTP_PROXY") = proxyUrl
env("HTTPS_PROXY") = proxyUrl
env("http_proxy") = proxyUrl
env("https_proxy") = proxyUrl
env("NO_PROXY") = noProxy
env("no_proxy") = noProxy

' 3. Locate Antigravity.exe (supports both per-user and per-machine Windows installs)
agExe = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe")
If Not fso.FileExists(agExe) Then
  altExe = sh.ExpandEnvironmentStrings("%ProgramFiles%\Antigravity\Antigravity.exe")
  If fso.FileExists(altExe) Then agExe = altExe
End If

extraArgs = ""
For Each arg In WScript.Arguments
  extraArgs = extraArgs & " """ & Replace(arg, """", "\""") & """"
Next

cmd = """" & agExe & """ --proxy-server=" & proxyUrl & " --proxy-bypass-list=""<-loopback>""" & extraArgs
sh.Run cmd, 1, False
