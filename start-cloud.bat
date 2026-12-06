@echo off
rem Like start.bat, but the model runs on a free cloud GPU (Kaggle or Colab) instead of this laptop.
rem   1. Run cloud\kaggle_ollama.ipynb on Kaggle (GPU + Internet on) and copy the trycloudflare address it prints.
rem   2. Double-click this file and paste the address, or pass it:  start-cloud.bat https://xxxx.trycloudflare.com
cd /d "%~dp0"

set "OLLAMA_URL=%~1"
if "%OLLAMA_URL%"=="" set /p "OLLAMA_URL=Paste the https://....trycloudflare.com address from the notebook: "
if "%OLLAMA_URL%"=="" goto :nourl
rem Remove a trailing slash if one was pasted.
if "%OLLAMA_URL:~-1%"=="/" set "OLLAMA_URL=%OLLAMA_URL:~0,-1%"

echo Checking the cloud model server...
curl -s -m 15 "%OLLAMA_URL%/api/version" | findstr /c:"version" >nul
if errorlevel 1 (
  echo Could not reach %OLLAMA_URL%/api/version
  echo Is the notebook still running? Did you copy the whole address?
  pause
  goto :eof
)

set PBA_PLANNER=ollama
set PBA_MODEL=qwen2.5vl:3b
rem A GPU step takes seconds; anything over 90 s means the session died. Cloudflare cuts requests at 100 s.
set PBA_OLLAMA_TIMEOUT=90
rem The GPU has room for a larger context.
set PBA_NUM_CTX=8192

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

start "PBA server (cloud GPU) - port 8000" cmd /k server\.venv\Scripts\python.exe -m uvicorn app:app --app-dir server --host 127.0.0.1 --port 8000
if "%PORTS%"=="0" start "PBA test page - port 5500" cmd /k python -m http.server 5500 --bind 127.0.0.1 -d test-site

echo.
echo Model:     %PBA_MODEL% on %OLLAMA_URL%
echo Server:    http://127.0.0.1:8000/health
echo Test page: http://127.0.0.1:5500
echo Close the two new windows to stop. Stop the Kaggle session too, to save GPU hours.
goto :eof

:nourl
echo No address given.
pause
goto :eof

:error
echo Setup failed. Check that Python 3 is installed and on PATH.
pause
