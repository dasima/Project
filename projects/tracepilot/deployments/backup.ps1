#requires -Version 5.1
# Operates only on the already-running local TracePilot Compose database.
# The archive always travels via docker cp, never through a PowerShell pipeline.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)]
    [ValidateSet('backup','verify','restore')]
    [string]$Mode,
    [string]$Archive
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-TracePilotDocker {
    param([Parameter(Mandatory=$true)][string[]]$DockerArguments)
    $lines = & docker.exe @DockerArguments
    if ($LASTEXITCODE -ne 0) {
        throw "Docker $($DockerArguments[0]) failed with exit code $LASTEXITCODE."
    }
    return $lines
}

function Get-TracePilotCounts {
    param([string]$Container, [string]$Dump, [string]$Folder)
    # Count COPY records from this exact dump, never from a later live snapshot.
    # Only the number leaves the private container directory.
    $counter = '/^COPY (tracepilot[.])?(accounts|runs) \(.*\) FROM stdin;$/ { active=1; blocks++; next } active && /^\\[.]$/ { active=0; ends++; next } active { n++ } END { if (blocks != 1 || ends != 1) exit 21; print n+0 }'
    $counts = @{}
    foreach ($table in @('accounts','runs')) {
        $sqlFile = "$Folder/$table.sql"
        Invoke-TracePilotDocker -DockerArguments @(
            'exec',$Container,'pg_restore','--format=custom','--data-only','--schema=tracepilot',
            "--table=$table","--file=$sqlFile",$Dump
        ) | Out-Null
        $value = Invoke-TracePilotDocker -DockerArguments @('exec',$Container,'awk',$counter,$sqlFile)
        if ([string]$value -notmatch '^[0-9]+$') { throw "Invalid COPY record count for $table." }
        $counts[$table] = [long]$value
    }
    return $counts
}

$source = 'tracepilot_team'
$nonce = [guid]::NewGuid().ToString('N')
$root = Split-Path -Parent $PSScriptRoot
$restored = $null
$metadata = $null

if ($Mode -eq 'backup') {
    if ($Archive) { throw 'backup creates a unique file. Do not pass -Archive.' }
    $dir = Join-Path $root 'runtime\backups'
    [void][System.IO.Directory]::CreateDirectory($dir)
    $stamp = [datetime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
    $Archive = Join-Path $dir "tracepilot_team-$stamp-$nonce.dump"
    if ((Test-Path -LiteralPath $Archive) -or (Test-Path -LiteralPath "$Archive.json")) {
        throw 'Backup file already exists.'
    }
} else {
    if ([string]::IsNullOrWhiteSpace($Archive)) { throw 'verify and restore require -Archive <path.dump>.' }
    $file = Get-Item -LiteralPath $Archive
    if ($file.PSIsContainer -or $file.Extension -ne '.dump' -or $file.Length -lt 5) {
        throw 'A non-empty PostgreSQL .dump file is required.'
    }
    $Archive = $file.FullName
    $metadata = Get-Content -LiteralPath "$Archive.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($metadata.format -ne 'tracepilot-team-v1' -or $metadata.database -ne $source -or
        $metadata.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or
        $metadata.bytes -ne $file.Length -or
        $metadata.sha256 -ne (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash) {
        throw 'Archive metadata, length or SHA-256 mismatch.'
    }
}

# Refuse remote Docker contexts, even when they have matching Compose labels.
$endpoint = $env:DOCKER_HOST
if (-not $endpoint -or $env:DOCKER_CONTEXT) {
    $endpoint = Invoke-TracePilotDocker -DockerArguments @('context','inspect','--format','{{.Endpoints.docker.Host}}')
}
if ([string]$endpoint -notmatch '^npipe:////[.]/pipe/(docker_engine|dockerDesktopLinuxEngine)$') {
    throw 'Use a local Windows Docker Desktop named-pipe context.'
}
$ids = @(Invoke-TracePilotDocker -DockerArguments @(
    'ps','--no-trunc','--filter','label=com.docker.compose.project=tracepilot-team',
    '--filter','label=com.docker.compose.service=database','--format','{{.ID}}'
))
if ($ids.Count -ne 1 -or $ids[0] -notmatch '^[a-f0-9]{64}$') {
    throw 'Expected exactly one running tracepilot-team database container. No services were started.'
}
$cid = $ids[0]
$connection = @('-h','/var/run/postgresql','-U','tracepilot','-w')
$psql = @('exec',$cid,'psql','-X','-qAt','-v','ON_ERROR_STOP=1') + $connection
$check = "SELECT current_database() || '|' || current_user || '|' || (current_setting('server_version_num')::int / 10000)::text"
$identity = Invoke-TracePilotDocker -DockerArguments ($psql + @('-d',$source,'-c',$check))
if ($identity -cne 'tracepilot_team|tracepilot|16') { throw 'Unexpected database, role or server version.' }

$tmp = "/tmp/tracepilot-backup-$nonce"
if ($tmp -cnotmatch '^/tmp/tracepilot-backup-[a-f0-9]{32}$') { throw 'Invalid temporary directory.' }
$dump = "$tmp/team.dump"
$location = '{0}:{1}' -f $cid,$dump
Invoke-TracePilotDocker -DockerArguments @('exec',$cid,'mkdir','-m','700',$tmp) | Out-Null
try {
    if ($Mode -eq 'backup') {
        Invoke-TracePilotDocker -DockerArguments (@('exec',$cid,'pg_dump') + $connection + @(
            '-Fc','--no-owner','--no-privileges','-d',$source,'-f',$dump
        )) | Out-Null
        Invoke-TracePilotDocker -DockerArguments @('cp',$location,$Archive) | Out-Null
    } else {
        Invoke-TracePilotDocker -DockerArguments @('cp',$Archive,$location) | Out-Null
    }

    $hash = (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash
    $checksum = Invoke-TracePilotDocker -DockerArguments @('exec',$cid,'sha256sum',$dump)
    if (($checksum -split '\s+')[0] -ne $hash -or ($Mode -ne 'backup' -and $metadata.sha256 -ne $hash)) {
        throw 'Archive checksum mismatch after docker cp.'
    }
    # Inspect the table of contents and decompress all sections without a DB connection.
    Invoke-TracePilotDocker -DockerArguments @('exec',$cid,'pg_restore','--format=custom','--list',$dump) | Out-Null
    Invoke-TracePilotDocker -DockerArguments @('exec',$cid,'pg_restore','--format=custom','--file=/dev/null',$dump) | Out-Null
    $count = Get-TracePilotCounts -Container $cid -Dump $dump -Folder $tmp
    if ($Mode -eq 'backup') {
        $metadata = [ordered]@{
            format = 'tracepilot-team-v1'
            database = $source
            created_utc = [datetime]::UtcNow.ToString('o')
            sha256 = $hash
            bytes = (Get-Item -LiteralPath $Archive).Length
            accounts = $count.accounts
            runs = $count.runs
        }
        $metadata | ConvertTo-Json | Out-File -LiteralPath "$Archive.json" -Encoding UTF8 -NoClobber
    } elseif ($metadata.accounts -ne $count.accounts -or $metadata.runs -ne $count.runs) {
        throw 'The number of archived accounts or runs does not match the manifest.'
    }

    if ($Mode -eq 'restore') {
        # No target parameter, no --clean, no --create, no DROP DATABASE.
        # A name collision fails createdb before any restore is attempted.
        $restored = 'tracepilot_restore_' + [guid]::NewGuid().ToString('N')
        if ($restored -cnotmatch '^tracepilot_restore_[a-f0-9]{32}$' -or $restored -eq $source) {
            throw 'Unsafe restore destination.'
        }
        Invoke-TracePilotDocker -DockerArguments (@('exec',$cid,'createdb') + $connection + @(
            "--maintenance-db=$source",'--template=template0',$restored
        )) | Out-Null
        Write-Host "Created isolated database $restored. It is retained even if validation fails."
        $emptyQuery = "SELECT current_database() || '|' || (to_regnamespace('tracepilot') IS NULL)::text"
        $empty = Invoke-TracePilotDocker -DockerArguments ($psql + @('-d',$restored,'-c',$emptyQuery))
        if ($empty -cne "$restored|true") { throw 'Restore target was not empty.' }
        Invoke-TracePilotDocker -DockerArguments (@('exec',$cid,'pg_restore') + $connection + @(
            '--format=custom','--no-owner','--no-privileges','--single-transaction','--exit-on-error',
            '-d',$restored,$dump
        )) | Out-Null
        $sql = "SELECT current_database() || '|' || (SELECT count(*) FROM tracepilot.accounts)::text || '|' || (SELECT count(*) FROM tracepilot.runs)::text"
        $actual = Invoke-TracePilotDocker -DockerArguments ($psql + @('-d',$restored,'-c',$sql))
        if ($actual -cne "$restored|$($count.accounts)|$($count.runs)") {
            throw "Restored account or run counts differ in $restored."
        }
    }
    [pscustomobject]@{
        Mode = $Mode
        Archive = $Archive
        Manifest = "$Archive.json"
        SHA256 = $hash
        Accounts = $count.accounts
        Runs = $count.runs
        RestoredDatabase = $restored
    }
} finally {
    # Remove only this invocation's three named temporary files inside its container.
    try {
        Invoke-TracePilotDocker -DockerArguments @('exec',$cid,'rm','-f','--',$dump,"$tmp/accounts.sql","$tmp/runs.sql") | Out-Null
        Invoke-TracePilotDocker -DockerArguments @('exec',$cid,'rmdir','--',$tmp) | Out-Null
    } catch {
        Write-Warning "Unable to clean the private container directory $tmp. Check the database container."
    }
}
