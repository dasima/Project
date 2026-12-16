@echo off
setlocal
cd /d "%~dp0"
set "NODE_BIN=node"
where.exe node >nul 2>&1
if errorlevel 1 set "NODE_BIN=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
"%NODE_BIN%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or newer is required. https://nodejs.org/
  pause
  exit /b 1
)
echo Buyer: http://127.0.0.1:8796/
echo Admin: http://127.0.0.1:8796/admin/
echo Keep this window open. Press Ctrl+C to stop.
"%NODE_BIN%" server/index.mjs
if errorlevel 1 pause
endlocal
