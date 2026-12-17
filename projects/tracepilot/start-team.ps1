[CmdletBinding()]
param(
    [ValidateSet('demo','all','api','worker','db','init','test','monitor','grafana','stop','eval')]
    [string] $Mode = 'demo',
    [switch] $Source,
    [switch] $UseRunningDB,
    [ValidateRange(1,65535)][int] $Port = 8936,
    [string] $ConfigDir
)
$ErrorActionPreference = 'Stop'
if (-not $ConfigDir) { $ConfigDir = Join-Path $PSScriptRoot 'runtime' }
function New-TracePilotPassword {
    $data = New-Object byte[] 32
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($data) } finally { $generator.Dispose() }
    return [BitConverter]::ToString($data).Replace('-','')
}
function Write-TracePilotSecret([string]$Path,[string]$Value) {
    $stream = [IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
        $stream.Write($bytes,0,$bytes.Length)
    } finally { $stream.Dispose() }
}
function Invoke-TracePilotProgram([string]$Name,[string[]]$Options) {
    $exe = Join-Path $PSScriptRoot "tracepilot-$Name.exe"
    if ($Source -or -not (Test-Path -LiteralPath $exe)) {
        go run "./cmd/$Name" @Options
    } else {
        & $exe @Options
    }
    if ($LASTEXITCODE -ne 0) { throw "TracePilot $Name failed" }
}
$save = @{}
foreach ($name in 'TP_DB_PASSWORD','TP_TEAM_DATABASE_URL','TP_ADMIN_PASSWORD','TP_DEVELOPER_PASSWORD','TP_REVIEWER_PASSWORD','TRACEPILOT_TEAM_TEST_DB','TRACEPILOT_VECTOR_TEST_DB','TRACEPILOT_EVAL_TEST_DATABASE_URL','GOOS','GOARCH','CGO_ENABLED') {
    $save[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
}
Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Mode -eq 'eval') {
        Invoke-TracePilotProgram 'eval' @('-split','all','-variant','ABC','-gate')
        return
    }
    if ($Mode -eq 'monitor') {
        New-Item -ItemType Directory -Path 'runtime/monitor-bin','runtime/monitor-git' -Force | Out-Null
        if ($Source -or -not (Test-Path -LiteralPath 'runtime/monitor-bin/simulator' -PathType Leaf)) {
            $env:GOOS='linux'
            $env:GOARCH='amd64'
            $env:CGO_ENABLED='0'
            go build -trimpath -o runtime/monitor-bin/simulator ./cmd/simulator
            if ($LASTEXITCODE -ne 0) { throw 'Build simulator failed' }
        }
        docker compose -f deployments/monitor/compose.yml up -d
        if ($LASTEXITCODE -ne 0) { throw 'Monitor stack failed' }
        Write-Host 'Wait for http://127.0.0.1:18937/ready before submitting a monitor task.'
        return
    }
    if ($Mode -eq 'grafana') {
        docker compose -f deployments/observability/compose.yml up -d
        if ($LASTEXITCODE -ne 0) { throw 'Start the monitor stack first' }
        Write-Host 'http://127.0.0.1:18940/'
        return
    }
    if ($Mode -eq 'demo' -and ($env:TP_ENABLE_LIVE -eq '1' -or $env:TP_ENABLE_EMBED -eq '1' -or $env:TP_TEAM_DATABASE_URL)) {
        throw 'Demo only supports the local exercise database and offline models. Use -Mode all for configured services.'
    }
    $ConfigDir = [IO.Path]::GetFullPath($ConfigDir)
    $passwordPath = Join-Path $ConfigDir 'team-password.txt'
    $accountsPath = Join-Path $ConfigDir 'team-accounts.json'
    if (-not $env:TP_TEAM_DATABASE_URL -or $Mode -in 'db','stop','test') {
        if (-not (Test-Path -LiteralPath $passwordPath -PathType Leaf)) {
            if ($Mode -eq 'stop' -or $UseRunningDB) { throw 'Missing team-password.txt' }
            $existing = docker volume ls --filter 'name=^tracepilot-team_teamdata$' --format '{{.Name}}'
            if ($LASTEXITCODE -ne 0) { throw 'Check Docker Desktop' }
            if ($existing -contains 'tracepilot-team_teamdata') {
                throw 'Existing team volume detected. Use -ConfigDir with the original runtime directory. No credentials changed.'
            }
            New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
            Write-TracePilotSecret $passwordPath (New-TracePilotPassword)
        }
        $env:TP_DB_PASSWORD = [IO.File]::ReadAllText($passwordPath).Trim()
        if ($env:TP_DB_PASSWORD -notmatch '^[0-9a-fA-F]{64}$') { throw 'Invalid local database password file' }
        if ($Mode -eq 'stop') {
            docker compose -f deployments/compose.team.yml stop database
            if ($LASTEXITCODE -ne 0) { throw 'Database stop failed' }
            return
        }
        if (-not $UseRunningDB) {
            docker compose -f deployments/compose.team.yml up -d --wait database
            if ($LASTEXITCODE -ne 0) { throw 'Check Docker Desktop and port 55484' }
        }
        if ($Mode -eq 'db') { return }
        $env:TP_TEAM_DATABASE_URL = "postgres://tracepilot:$($env:TP_DB_PASSWORD)@127.0.0.1:55484/tracepilot_team?sslmode=disable"
        if ($Mode -eq 'test') {
            $env:TRACEPILOT_TEAM_TEST_DB = $env:TP_TEAM_DATABASE_URL
            $env:TRACEPILOT_VECTOR_TEST_DB = $env:TP_TEAM_DATABASE_URL
            $env:TRACEPILOT_EVAL_TEST_DATABASE_URL = $env:TP_TEAM_DATABASE_URL
            go test -p 1 -count=1 ./...
            if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
            return
        }
        if (-not (Test-Path -LiteralPath $accountsPath -PathType Leaf)) {
            $accounts = @{ admin=New-TracePilotPassword; developer=New-TracePilotPassword; reviewer=New-TracePilotPassword }
            Write-TracePilotSecret $accountsPath ($accounts | ConvertTo-Json -Compress)
        }
        $accounts = [IO.File]::ReadAllText($accountsPath) | ConvertFrom-Json
        foreach ($role in 'admin','developer','reviewer') {
            $name = 'TP_' + $role.ToUpperInvariant() + '_PASSWORD'
            if (-not $save[$name]) { [Environment]::SetEnvironmentVariable($name,$accounts.$role,'Process') }
        }
        Write-Host "Local account file: $accountsPath"
    }
    $app = 'api'
    if ($Mode -eq 'worker') { $app = 'worker' }
    $options = @('-mode',$Mode,'-addr',"127.0.0.1:$Port")
    if ($Mode -eq 'demo') { $options[1] = 'all'; $options += '-demo' }
    Invoke-TracePilotProgram $app $options
} finally {
    foreach ($key in $save.Keys) { [Environment]::SetEnvironmentVariable($key,$save[$key],'Process') }
    Pop-Location
}
