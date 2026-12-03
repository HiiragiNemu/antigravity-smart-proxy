$ErrorActionPreference = 'Stop'
$baseDir = $PSScriptRoot
$agExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
if (-not (Test-Path -LiteralPath $agExe -PathType Leaf)) {
    $altExe = Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe'
    if (Test-Path -LiteralPath $altExe -PathType Leaf) { $agExe = $altExe }
}
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$daemonVbs = Join-Path $baseDir 'Start-SmartProxyHidden.vbs'

if (-not (Test-Path -LiteralPath $agExe)) {
    throw "Antigravity.exe not found at $agExe"
}

# 1. Register hidden smart-proxy daemon in HKCU\...\Run for automatic startup at Windows login
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runValue = "`"$wscript`" //nologo `"$daemonVbs`""
Set-ItemProperty -Path $runKey -Name 'AntigravitySmartProxy' -Value $runValue
Write-Output "Registered HKCU Run: AntigravitySmartProxy -> $runValue"

# 2. Wrap/heal all Desktop, Start Menu, Taskbar shortcuts and antigravity:// protocol handler
& (Join-Path $baseDir 'Heal-Wrapper.ps1')

# 3. Restart watchdog + smart-proxy.mjs daemon cleanly so latest code is active (gap ~1s)
Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf($daemonVbs, [StringComparison]::OrdinalIgnoreCase) -ge 0
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output "Stopped previous watchdog PID=$($_.ProcessId)"
}
$targetScript = Join-Path $baseDir 'smart-proxy.mjs'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf($targetScript, [StringComparison]::OrdinalIgnoreCase) -ge 0
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output "Restarting previous smart-proxy.mjs PID=$($_.ProcessId)"
}
Start-Sleep -Milliseconds 300

Start-Process -FilePath $wscript -ArgumentList "//nologo `"$daemonVbs`"" -WindowStyle Hidden
Start-Sleep -Milliseconds 900
$status = Invoke-RestMethod -Uri 'http://127.0.0.1:17897/__status' -NoProxy -TimeoutSec 5
Write-Output ("Smart Proxy live status: " + ($status | ConvertTo-Json -Compress))
Write-Output "INSTALL_SMART_PROXY_WRAPPER_OK"
