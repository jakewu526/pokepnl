$projectDir = "C:\Users\jakew\Desktop\Claude Code Design\Pokemon App"
$logDir = Join-Path $projectDir "logs"
$logFile = Join-Path $logDir "price-sync.log"
$successMarker = Join-Path $logDir "last-sync-success.txt"
$lockFile = Join-Path $logDir "price-sync.lock"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Log($message) {
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    "$timestamp $message" | Out-File -FilePath $logFile -Append -Encoding utf8
}

function Notify($title, $message) {
    try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        $notify = New-Object System.Windows.Forms.NotifyIcon
        $notify.Icon = [System.Drawing.SystemIcons]::Warning
        $notify.Visible = $true
        $notify.ShowBalloonTip(15000, $title, $message, [System.Windows.Forms.ToolTipIcon]::Error)
        Start-Sleep -Seconds 1
        $notify.Dispose()
    } catch { }
}

# Native commands (docker, npm) write routine status to stderr even on success;
# run them under Continue so that doesn't get treated as a terminating error.
$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Set-Location $projectDir

# --- Single-instance lock -------------------------------------------------
# The task can now also fire as a catch-up after a missed 6 AM run, so make
# sure two copies never ingest at once. A lock older than 6h is treated as stale.
if (Test-Path $lockFile) {
    $age = (Get-Date) - (Get-Item $lockFile).LastWriteTime
    if ($age.TotalHours -lt 6) {
        Log "Another sync is already running (lock is $([int]$age.TotalMinutes) min old); exiting."
        exit 0
    }
    Log "Removing stale lock ($([int]$age.TotalHours)h old)."
}
Get-Date -Format o | Out-File -FilePath $lockFile -Encoding utf8
Register-EngineEvent PowerShell.Exiting -Action { Remove-Item $using:lockFile -ErrorAction SilentlyContinue } | Out-Null

Log "=== daily price sync starting ==="

# --- Docker / Postgres ----------------------------------------------------
function Docker-Ready { docker info *> $null; return ($LASTEXITCODE -eq 0) }

function Ensure-Postgres {
    if (-not (Docker-Ready)) {
        Log "Docker daemon not responding; launching Docker Desktop..."
        $exe = "C:\Program Files\Docker\Docker\Docker Desktop.exe"
        if (Test-Path $exe) { Start-Process $exe }
        $deadline = (Get-Date).AddMinutes(6)
        while ((Get-Date) -lt $deadline -and -not (Docker-Ready)) { Start-Sleep -Seconds 10 }
        if (-not (Docker-Ready)) {
            Log "!!! Docker daemon still not responding after 6 minutes"
            return $false
        }
        Log "Docker daemon is up."
    }
    docker compose up -d *>> $logFile
    if ($LASTEXITCODE -ne 0) { Log "!!! docker compose up failed (exit $LASTEXITCODE)"; return $false }
    # Wait until Postgres actually accepts connections, not just until the container exists.
    for ($i = 0; $i -lt 30; $i++) {
        docker exec pokemonapp-postgres-1 pg_isready -U pokemon *> $null
        if ($LASTEXITCODE -eq 0) { return $true }
        Start-Sleep -Seconds 5
    }
    Log "!!! Postgres did not become ready within 150s"
    return $false
}

# --- Steps with retries ---------------------------------------------------
# Transient failures (PriceCharting 503s, a dropped DB connection) used to
# kill the whole run. Retry each step, and keep going past a step that still
# fails so one bad source doesn't block the others.
function Run-Step($label, $scriptBlock, $attempts = 3) {
    for ($n = 1; $n -le $attempts; $n++) {
        Log "$label (attempt $n/$attempts)..."
        & $scriptBlock *>> $logFile
        if ($LASTEXITCODE -eq 0) { return $true }
        Log "!!! $label FAILED (exit code $LASTEXITCODE)"
        if ($n -lt $attempts) {
            $wait = 120 * $n
            Log "Retrying in $wait seconds..."
            Start-Sleep -Seconds $wait
            if (-not (Ensure-Postgres)) { Log "Postgres still unavailable." }
        }
    }
    return $false
}

$failed = @()

if (-not (Ensure-Postgres)) {
    Log "=== daily price sync FAILED (no database) ==="
    Notify "Pokemon price sync failed" "Docker/Postgres is not available. Prices are not updating."
    Remove-Item $lockFile -ErrorAction SilentlyContinue
    exit 1
}

if (-not (Run-Step "Running ingest:cards:pricecharting" { npm run ingest:cards:pricecharting })) { $failed += "cards:pricecharting" }
# TCGplayer is the preferred sealed price source (see SEALED_PRICE_SOURCES in
# lib/sealed.ts), so it has to refresh on the same cadence as PriceCharting.
if (-not (Run-Step "Running ingest:sealed:tcgcsv" { npm run ingest:sealed:tcgcsv })) { $failed += "sealed:tcgcsv" }
if (-not (Run-Step "Running ingest:sealed:pricecharting" { npm run ingest:sealed:pricecharting })) { $failed += "sealed:pricecharting" }
# Always runs: keeps CardLatestPrice (price-sort lookup) in step with whatever
# PriceSnapshot rows the ingest steps managed to write.
if (-not (Run-Step "Running refresh:card-prices" { npm run refresh:card-prices })) { $failed += "refresh:card-prices" }

Remove-Item $lockFile -ErrorAction SilentlyContinue

if ($failed.Count -eq 0) {
    Get-Date -Format o | Out-File -FilePath $successMarker -Encoding utf8
    Log "=== daily price sync completed successfully ==="
    exit 0
} else {
    Log "=== daily price sync FAILED: $($failed -join ', ') ==="
    Notify "Pokemon price sync failed" "Steps failed: $($failed -join ', '). See logs\price-sync.log"
    exit 1
}
