param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 8896,
    [string]$JdkHome = $env:JAVA_HOME,
    [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    if (-not $JdkHome) {
        $compiler = Get-Command javac.exe -ErrorAction SilentlyContinue
        if ($compiler) {
            $JdkHome = Split-Path -Parent (Split-Path -Parent $compiler.Source)
        } else {
            $JdkHome = Get-ChildItem -Path "$env:ProgramFiles\JetBrains\*\jbr\bin\javac.exe" -ErrorAction SilentlyContinue |
                Select-Object -First 1 | ForEach-Object { $_.Directory.Parent.FullName }
        }
    }
    if (-not $JdkHome -or -not (Test-Path -LiteralPath (Join-Path $JdkHome 'bin\javac.exe'))) {
        throw 'A JDK 11+ installation is required. Set JAVA_HOME or pass -JdkHome.'
    }
    if (-not (Test-Path -LiteralPath 'node_modules/.bin/vite.cmd')) {
        & pnpm.cmd install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
    }
    & pnpm.cmd build
    if ($LASTEXITCODE -ne 0) { throw 'React build failed.' }

    New-Item -ItemType Directory -Path 'build/classes' -Force | Out-Null
    $javaSources = Get-ChildItem -LiteralPath 'backend' -Filter '*.java' | ForEach-Object { $_.FullName }
    & (Join-Path $JdkHome 'bin\javac.exe') --release 11 --add-modules jdk.httpserver -encoding UTF-8 -d 'build/classes' $javaSources
    if ($LASTEXITCODE -ne 0) { throw 'Java build failed. Use JDK 11 or newer.' }
    if (-not $BuildOnly) {
        & (Join-Path $JdkHome 'bin\java.exe') '-Dfile.encoding=UTF-8' --add-modules jdk.httpserver -cp 'build/classes' Main $Port
        if ($LASTEXITCODE -ne 0) { throw 'Java server exited with an error.' }
    }
} finally {
    Pop-Location
}
