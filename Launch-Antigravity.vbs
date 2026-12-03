' Zero-flash wrapper launcher for Google Antigravity with automatic WireGuard <-> Clash Verge routing.
' Ensures local smart proxy (127.0.0.1:17897) is running, injects process-scoped proxy env vars
' ONLY for Antigravity.exe and its child language_server.exe, and launches Antigravity cleanly.

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)

' 1. Ensure smart-proxy.mjs is running on 127.0.0.1:17897 (idempotent: exits immediately if already bound)
nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
sh.Run """" & nodeExe & """ """ & baseDir & "\smart-proxy.mjs""", 0, False

' Brief wait so 127.0.0.1:17897 is listening on cold boot (poll up to 1.5s)
Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
For i = 1 To 10
  On Error Resume Next
  http.setTimeouts 200, 200, 200, 200
  http.Open "GET", "http://127.0.0.1:17897/__status", False
  http.Send
  If Err.Number = 0 And http.Status = 200 Then Exit For
  Err.Clear
  On Error GoTo 0
  WScript.Sleep 150
Next
On Error GoTo 0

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

' 3. Forward any command-line arguments and launch official Antigravity.exe untouched
agExe = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe")
extraArgs = ""
For Each arg In WScript.Arguments
  extraArgs = extraArgs & " """ & Replace(arg, """", "\""") & """"
Next

cmd = """" & agExe & """ --proxy-server=" & proxyUrl & " --proxy-bypass-list=""<-loopback>""" & extraArgs
sh.Run cmd, 1, False
