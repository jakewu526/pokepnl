$projectDir = "C:\Users\jakew\Desktop\Claude Code Design\Pokemon App"
$logDir = Join-Path $projectDir "logs"
$logFile = Join-Path $logDir "prod-health.log"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Log($message) {
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    "$timestamp $message" | Out-File -FilePath $logFile -Append -Encoding utf8
}

function Notify($title, $message) {
    Add-Type -AssemblyName System.Windows.Forms
    $notify = New-Object System.Windows.Forms.NotifyIcon
    $notify.Icon = [System.Drawing.SystemIcons]::Warning
    $notify.Visible = $true
    $notify.ShowBalloonTip(15000, $title, $message, [System.Windows.Forms.ToolTipIcon]::Error)
    Start-Sleep -Seconds 1
    $notify.Dispose()
}

# Desktop (local) and mobile/remote (tailnet) both need to be reachable —
# a local-only check can't catch the tailnet cert/tunnel dying while the
# NSSM service itself stays up.
$targets = @(
    @{ Name = "Desktop (localhost:3000)"; Url = "http://localhost:3000" },
    @{ Name = "Mobile/remote (tailnet)"; Url = "https://jakepc.tail593b76.ts.net" }
)

$failures = @()

foreach ($target in $targets) {
    try {
        $response = Invoke-WebRequest -Uri $target.Url -UseBasicParsing -TimeoutSec 10
        if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) {
            Log "OK   $($target.Name) -> $($response.StatusCode)"
        } else {
            Log "FAIL $($target.Name) -> unexpected status $($response.StatusCode)"
            $failures += $target.Name
        }
    } catch {
        Log "FAIL $($target.Name) -> $($_.Exception.Message)"
        $failures += $target.Name
    }
}

# Data freshness: the daily price sync writes this marker only on a fully
# successful run. If it goes stale, prices silently stop updating (this went
# unnoticed for ~2 months in Sept-Nov 2026), so alert, at most once per day.
$marker = Join-Path $logDir "last-sync-success.txt"
$staleFlag = Join-Path $logDir "stale-sync-alerted.txt"
$staleHours = 36
$lastOk = $null
if (Test-Path $marker) { try { $lastOk = [datetime](Get-Content $marker -Raw).Trim() } catch { } }
if ($null -eq $lastOk -or ((Get-Date) - $lastOk).TotalHours -gt $staleHours) {
    $since = if ($lastOk) { $lastOk.ToString("yyyy-MM-dd HH:mm") } else { "never recorded" }
    Log "WARN price sync is stale (last success: $since)"
    $alertedToday = (Test-Path $staleFlag) -and ((Get-Item $staleFlag).LastWriteTime.Date -eq (Get-Date).Date)
    if (-not $alertedToday) {
        Notify "Pokemon prices are stale" "Last successful price sync: $since"
        Get-Date -Format o | Out-File -FilePath $staleFlag -Encoding utf8
    }
}

if ($failures.Count -gt 0) {
    $msg = "Prod unreachable: $($failures -join ', ')"
    Log "!!! $msg"
    Notify "PokemonTCGApp prod is down" $msg
    exit 1
} else {
    exit 0
}
