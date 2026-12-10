# Test automatic restore using only a disposable Compose project.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
$previousRestore = [Environment]::GetEnvironmentVariable('DB_AUTO_RESTORE', 'Process')
$project = 'mal-restore-drill-' + (Get-Date -Format 'yyyyMMddHHmmss')
$composeArgs = @('-p', $project, '-f', 'compose.yaml', '-f', 'compose.restore-test.yaml')
$started = $false

function Run-Compose([string[]]$Arguments) {
    # Windows PowerShell 5.1 treats native stderr progress messages as errors
    # when ErrorActionPreference is Stop, even if Docker exits successfully.
    $ErrorActionPreference = 'Continue'
    & docker compose @composeArgs @Arguments 1>$null 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Docker Compose failed: $($Arguments -join ' ')" }
}

function Read-DrillSql([string]$Sql) {
    $ErrorActionPreference = 'Continue'
    $result = & docker compose @composeArgs exec -T pg1 psql -h db -U tracker -d tracker -v ON_ERROR_STOP=1 -Atc $Sql 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Database verification failed: $Sql" }
    return ($result | Select-Object -Last 1).Trim()
}

try {
    $backupStartedAt = (Get-Date).ToUniversalTime()
    $ErrorActionPreference = 'Continue'
    & docker compose restart db-backup 1>$null 2>$null
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0) { throw 'Could not restart db-backup. Start the full stack first.' }
    $backup = $null
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        $backup = Get-ChildItem -Path 'backups/tracker-*.dump' -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending | Select-Object -First 1
        if ($backup -and $backup.LastWriteTimeUtc -ge $backupStartedAt) { break }
        Start-Sleep -Seconds 1
    }
    if (-not $backup -or $backup.LastWriteTimeUtc -lt $backupStartedAt) {
        throw 'A new backup did not appear within two minutes.'
    }

    $env:DB_AUTO_RESTORE = 'true'
    Run-Compose -Arguments @('build', 'pg1')
    $started = $true
    Run-Compose -Arguments @('up', '-d', '--wait', 'db')

    $countsSql = 'SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM progress), (SELECT count(*) FROM sync_jobs), (SELECT count(*) FROM mal_accounts), (SELECT coalesce(max(episode), 0) FROM progress)'
    $before = Read-DrillSql $countsSql
    $probe = Read-DrillSql "CREATE TABLE recovery_probe (message text); INSERT INTO recovery_probe VALUES ('written after backup'); SELECT count(*) FROM recovery_probe"
    if ($probe -ne '1') { throw 'The post-backup test write was not committed.' }

    # This removes only volumes owned by the uniquely named drill project.
    Run-Compose -Arguments @('down', '--volumes')
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Run-Compose -Arguments @('up', '-d', '--wait', 'db')
    $clock.Stop()

    $after = Read-DrillSql $countsSql
    $markerGone = Read-DrillSql "SELECT to_regclass('public.recovery_probe') IS NULL"
    $restored = $before -eq $after -and $markerGone -eq 't'
    $values = $after.Split('|')

    [pscustomobject]@{
        Backup             = $backup.Name
        BackupCreated      = $backup.LastWriteTime
        RestoreTimeSeconds = [math]::Round($clock.Elapsed.TotalSeconds, 2)
        RestoredDataMatched = $restored
        Users              = $values[0]
        ProgressRows       = $values[1]
        SyncJobs           = $values[2]
        MALAccounts        = $values[3]
        LatestEpisode      = $values[4]
        LostAfterBackup    = if ($markerGone -eq 't') { '1 committed test write (recovery_probe)' } else { 'test write still present' }
    } | Format-List

    if (-not $restored) { throw 'Restored data did not match the initial backup or the test write survived.' }
} finally {
    if ($started) {
        $ErrorActionPreference = 'Continue'
        & docker compose @composeArgs down --volumes 1>$null 2>$null
    }
    [Environment]::SetEnvironmentVariable('DB_AUTO_RESTORE', $previousRestore, 'Process')
    Pop-Location
}
