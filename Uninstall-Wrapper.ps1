$ErrorActionPreference = 'Stop'
$baseDir = $PSScriptRoot
$backupDir = Join-Path $baseDir 'backup-shortcuts'

# 1. Remove login autostart
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AntigravitySmartProxy' -ErrorAction SilentlyContinue
Write-Output "Removed HKCU Run: AntigravitySmartProxy"

# 2. Restore original shortcuts
$shortcuts = @(
    @{ Name = 'Desktop'; Path = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity.lnk') },
    @{ Name = 'UserDesktop'; Path = (Join-Path $env:USERPROFILE 'Desktop\Antigravity.lnk') },
    @{ Name = 'StartMenu'; Path = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity.lnk') },
    @{ Name = 'StartMenuSub'; Path = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity\Antigravity.lnk') },
    @{ Name = 'TaskBar'; Path = (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Antigravity.lnk') }
)
foreach ($item in $shortcuts) {
    $bakPath = Join-Path $backupDir ($item.Name + '-Antigravity.lnk.bak')
    if (Test-Path -LiteralPath $bakPath) {
        Copy-Item -LiteralPath $bakPath -Destination $item.Path -Force
        Write-Output "Restored original $($item.Name) shortcut: $($item.Path)"
    }
}

# 3. Restore antigravity:// protocol handler if backed up
$protoBak = Join-Path $backupDir 'protocol-command.txt'
$protoKey = 'HKCU:\Software\Classes\antigravity\shell\open\command'
if ((Test-Path -LiteralPath $protoBak) -and (Test-Path -LiteralPath $protoKey)) {
    $origCmd = (Get-Content -LiteralPath $protoBak -Raw).Trim()
    if ($origCmd) {
        Set-ItemProperty -LiteralPath $protoKey -Name '(default)' -Value $origCmd
        Write-Output "Restored antigravity:// protocol handler: $origCmd"
    }
}

# 4. Stop watchdog and running smart-proxy.mjs process (scoped strictly to our script paths)
$daemonVbs = Join-Path $baseDir 'Start-SmartProxyHidden.vbs'
Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf($daemonVbs, [StringComparison]::OrdinalIgnoreCase) -ge 0
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output "Stopped watchdog PID=$($_.ProcessId)"
}
$targetScript = Join-Path $baseDir 'smart-proxy.mjs'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf($targetScript, [StringComparison]::OrdinalIgnoreCase) -ge 0
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output "Stopped smart-proxy.mjs PID=$($_.ProcessId)"
}
Write-Output "UNINSTALL_SMART_PROXY_WRAPPER_OK"
