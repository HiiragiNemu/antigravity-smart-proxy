# Live status & egress diagnostic helper (invoked by Check-Status.bat or PowerShell directly).
$ErrorActionPreference = 'Continue'
Write-Host '=== 1. Smart Proxy Status (http://127.0.0.1:17897/__status) ==='
try {
    $st = Invoke-RestMethod -Uri 'http://127.0.0.1:17897/__status' -NoProxy -TimeoutSec 4
    $st | ConvertTo-Json -Depth 4
} catch {
    Write-Host '[OFFLINE] Smart proxy is not running on 127.0.0.1:17897. Run Install.bat first.'
    exit 1
}

Write-Host ''
Write-Host '=== 2. Antigravity Main Process Proxy Flags ==='
$agProcs = @(Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -and ($_.CommandLine -notmatch '(?:^|\s)--type=') -and ($_.CommandLine -notmatch '(?:^|\s)--import=')
})
if ($agProcs.Count -eq 0) {
    Write-Host '(Antigravity is not currently running)'
} else {
    foreach ($p in $agProcs) {
        $wrapped = $p.CommandLine -match '--proxy-server=http://127\.0\.0\.1:17897'
        Write-Host ("PID=$($p.ProcessId) Wrapped=$wrapped")
    }
}

Write-Host ''
Write-Host '=== 3. Live Outbound Egress Test (via 127.0.0.1:17897) ==='
try {
    $trace = (Invoke-WebRequest -Uri 'https://www.cloudflare.com/cdn-cgi/trace' -Proxy 'http://127.0.0.1:17897' -UseBasicParsing -TimeoutSec 10).Content
    ($trace -split "`n") | Where-Object { $_ -match '^(loc|colo)=' } | ForEach-Object { Write-Host $_ }
} catch {
    Write-Host ('Egress probe failed: ' + $_.Exception.Message)
}
