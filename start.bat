@echo off
rem Starts the VLM server and the test page, each in its own window.
rem   start.bat        -> real model through Ollama (qwen2.5vl:3b)
rem   start.bat mock   -> rule-based mock planner (no model needed)
cd /d "%~dp0"

set PBA_PLANNER=ollama
if /i "%~1"=="mock" set PBA_PLANNER=mock
set PBA_MODEL=qwen2.5vl:3b

if not exist "server\.venv\Scripts\python.exe" (
  echo Setting up the Python environment, one time only...
  python -m venv server\.venv || goto :error
  server\.venv\Scripts\python.exe -m pip install -q -r server\requirements.txt || goto :error
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0free-ports.ps1"
set PORTS=%errorlevel%
if not "%PORTS%"=="0" if not "%PORTS%"=="10" (
  pause
  goto :eof
)

start "PBA server (%PBA_PLANNER%) - port 8000" cmd /k server\.venv\Scripts\python.exe -m uvicorn app:app --app-dir server --host 127.0.0.1 --port 8000
if "%PORTS%"=="0" start "PBA test page - port 5500" cmd /k python -m http.server 5500 --bind 127.0.0.1 -d test-site

echo.
echo Planner:   %PBA_PLANNER%
echo Server:    http://127.0.0.1:8000/health
echo Test page: http://127.0.0.1:5500
echo Close the two new windows to stop.
goto :eof

:error
echo Setup failed. Check that Python 3 is installed and on PATH.
pause
