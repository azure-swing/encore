@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set "PYTHONUTF8=1"
if exist ".venv\Scripts\python.exe" set "PATH=%CD%\.venv\Scripts;%PATH%"
if exist "runtime\python.exe" (
    set "PATH=%CD%\runtime;%PATH%"
    set "PYTHONNOUSERSITE=1"
    set "PYTHONPATH="
    set "PYTHONHOME="
)
if not "%~1"=="" (
    python -X utf8 -u backend\main.py run --rescan %*
    goto :finish
)
echo Encore - Local music library
echo   [1] Scan locally, without uploading audio
echo   [2] Scan and send 3 pending tracks to Gemini Decisions
echo   [3] Scan and send all pending tracks to Gemini Decisions
echo   [0] Exit
choice /c 0123 /n /m "Select [0-3]: "
if errorlevel 4 (
    python -X utf8 -u backend\main.py run --rescan
) else if errorlevel 3 (
    python -X utf8 -u backend\main.py run --rescan --limit 3
) else if errorlevel 2 (
    python -X utf8 -u backend\main.py scan
) else exit /b 0
:finish
set "RESULT=%ERRORLEVEL%"
python -X utf8 backend\main.py status
pause
exit /b %RESULT%
