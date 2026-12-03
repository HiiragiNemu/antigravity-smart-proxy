# Re-wraps all Antigravity Windows launch entry points (Desktop, Start Menu, Taskbar Pin, and antigravity:// protocol)
# to route through Launch-Antigravity.vbs -> 127.0.0.1:17897 smart proxy.
# Idempotent and safe to invoke repeatedly after Antigravity auto-updates.
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'

$baseDir = $PSScriptRoot
$backupDir = Join-Path $baseDir 'backup-shortcuts'
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

$agExe = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
if (-not (Test-Path -LiteralPath $agExe -PathType Leaf)) {
    $altExe = Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe'
    if (Test-Path -LiteralPath $altExe -PathType Leaf) { $agExe = $altExe }
}
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$launcherVbs = Join-Path $baseDir 'Launch-Antigravity.vbs'
$expectedArgs = "//nologo `"$launcherVbs`""

if (-not (Test-Path -LiteralPath $agExe -PathType Leaf)) {
    throw "Antigravity.exe not found at $agExe"
}

$wsh = New-Object -ComObject WScript.Shell
$candidates = @(
    @{ Name = 'Desktop'; Path = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity.lnk') },
    @{ Name = 'UserDesktop'; Path = (Join-Path $env:USERPROFILE 'Desktop\Antigravity.lnk') },
    @{ Name = 'StartMenu'; Path = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity.lnk') },
    @{ Name = 'StartMenuSub'; Path = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity\Antigravity.lnk') },
    @{ Name = 'TaskBar'; Path = (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Antigravity.lnk') }
)

$seen = @{}
$healed = New-Object 'System.Collections.Generic.List[string]'

foreach ($item in $candidates) {
    $norm = $item.Path.ToLowerInvariant()
    if ($seen.ContainsKey($norm)) { continue }
    $seen[$norm] = $true
    if (-not (Test-Path -LiteralPath $item.Path -PathType Leaf)) { continue }

    $sc = $wsh.CreateShortcut($item.Path)
    $isWrapped = ($sc.TargetPath -ieq $wscript) -and ($sc.Arguments -eq $expectedArgs)
    if (-not $isWrapped) {
        $bakPath = Join-Path $backupDir ($item.Name + '-Antigravity.lnk.bak')
        if (-not (Test-Path -LiteralPath $bakPath -PathType Leaf)) {
            Copy-Item -LiteralPath $item.Path -Destination $bakPath -Force
        }
        $sc.TargetPath = $wscript
        $sc.Arguments = $expectedArgs
        $sc.WorkingDirectory = Split-Path -Parent $agExe
        $sc.IconLocation = "$agExe,0"
        $sc.Description = 'Google Antigravity (Smart Proxy: Auto WireGuard / Clash Verge)'
        $sc.Save()
        $healed.Add($item.Name)
        if (-not $Quiet) { Write-Output "Wrapped $($item.Name) shortcut -> $($item.Path)" }
    }
}

# Also wrap HKCU antigravity:// URL protocol handler if present
$protoKey = 'HKCU:\Software\Classes\antigravity\shell\open\command'
if (Test-Path -LiteralPath $protoKey) {
    $curCmd = (Get-ItemProperty -LiteralPath $protoKey -Name '(default)' -ErrorAction SilentlyContinue).'(default)'
    $desiredCmd = "`"$wscript`" //nologo `"$launcherVbs`" `"%1`""
    if ($curCmd -ne $desiredCmd) {
        $protoBak = Join-Path $backupDir 'protocol-command.txt'
        if (-not (Test-Path -LiteralPath $protoBak -PathType Leaf) -and -not [string]::IsNullOrWhiteSpace($curCmd)) {
            [IO.File]::WriteAllText($protoBak, $curCmd, ([Text.UTF8Encoding]::new($false)))
        }
        Set-ItemProperty -LiteralPath $protoKey -Name '(default)' -Value $desiredCmd
        $healed.Add('ProtocolHandler')
        if (-not $Quiet) { Write-Output "Wrapped antigravity:// protocol handler -> $desiredCmd" }
    }
}

if (-not $Quiet) {
    if ($healed.Count -eq 0) { Write-Output 'ALL_WRAPPERS_INTACT' }
    else { Write-Output ('HEALED=' + ($healed -join ',')) }
}
