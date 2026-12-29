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
    python -X utf8 -u backend\embeddings.py %*
    goto :finish
)
python -X utf8 backend\embeddings.py status
echo.
echo   [1] Send 3 pending tracks to Gemini Embedding
echo   [2] Process all pending tracks
echo   [3] Include failed tracks
echo   [0] Exit
choice /c 0123 /n /m "Select [0-3]: "
if errorlevel 4 (
    python -X utf8 -u backend\embeddings.py run --retry-errors
) else if errorlevel 3 (
    python -X utf8 -u backend\embeddings.py run
) else if errorlevel 2 (
    python -X utf8 -u backend\embeddings.py run --limit 3
) else exit /b 0
:finish
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
