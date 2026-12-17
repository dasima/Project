param([ValidateSet('all','db','api','worker','test','stop')][string]$Mode='all',
      [switch]$Source, [int]$Port=8932)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$path = Join-Path $PSScriptRoot 'runtime/phase23-password.txt'
if (-not (Test-Path -LiteralPath $path)) {
    if ($Mode -eq 'stop') { throw 'Missing local configuration' }
    $existing = docker volume ls --filter 'name=^tracepilot-lessons_labdata$' --format '{{.Name}}'
    if ($LASTEXITCODE -ne 0) { throw 'Check Docker Desktop' }
    if ($existing -eq 'tracepilot-lessons_labdata') {
        throw 'This PC already has a TracePilot lab database. Start it from the original project directory containing runtime/phase23-password.txt. No data changed.'
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'runtime') | Out-Null
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    [IO.File]::WriteAllText($path, ([BitConverter]::ToString($bytes)).Replace('-', ''))
}
$env:TRACEPILOT_LAB_PASSWORD = [IO.File]::ReadAllText($path).Trim()
try {
    if ($Mode -eq 'stop') {
        docker compose -f compose.lab.yml stop db
        if ($LASTEXITCODE -ne 0) { throw 'Database stop failed' }
        return
    }
    docker compose -f compose.lab.yml up -d --wait db
    if ($LASTEXITCODE -ne 0) { throw 'Check Docker Desktop and port 55483' }
    if ($Mode -eq 'db') { return }
    $env:TRACEPILOT_DATABASE_URL = "postgres://tracepilot:$($env:TRACEPILOT_LAB_PASSWORD)@127.0.0.1:55483/tracepilot_lab?sslmode=disable"
    if ($Mode -eq 'test') {
        $env:TRACEPILOT_TEST_DB = $env:TRACEPILOT_DATABASE_URL
        go test -count=1 -v ./phase2 ./phase3/... ./cmd/lab
    } elseif ($Source -or -not (Test-Path -LiteralPath .\tracepilot-lab.exe)) {
        go run ./cmd/lab -mode $Mode -port $Port
    } else {
        & .\tracepilot-lab.exe -mode $Mode -port $Port
    }
    if ($LASTEXITCODE -ne 0) { throw 'TracePilot failed' }
} finally {
    Remove-Item Env:TRACEPILOT_LAB_PASSWORD,Env:TRACEPILOT_DATABASE_URL,Env:TRACEPILOT_TEST_DB -ErrorAction SilentlyContinue
}
