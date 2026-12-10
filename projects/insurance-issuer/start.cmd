@echo off
setlocal
cd /d "%~dp0"
py -3 -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>nul
if not errorlevel 1 goto use_launcher
python -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>nul
if not errorlevel 1 goto use_python
echo Python 3.10 or newer is required. Install Python and enable the PATH option.
pause
exit /b 1

:use_launcher
py -3 server.py %*
goto done

:use_python
python server.py %*

:done
if errorlevel 1 pause
