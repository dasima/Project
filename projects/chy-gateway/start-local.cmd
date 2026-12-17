@echo off
setlocal
cd /d "%~dp0"
python -B ops\start_local.py
if errorlevel 1 pause
