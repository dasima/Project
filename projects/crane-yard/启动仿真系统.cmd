@echo off
setlocal
cd /d "%~dp0"
set "NODE_BIN=node.exe"
if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" set "NODE_BIN=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
"%NODE_BIN%" -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>24 || major===24 && minor>=4 ? 0:1)" >nul 2>&1
if errorlevel 1 (
 echo Node.js 24.4 or newer is required. See README.md.
 pause
 exit /b 1
)
"%NODE_BIN%" launch.mjs
if errorlevel 1 pause
endlocal
