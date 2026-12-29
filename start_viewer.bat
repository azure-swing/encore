@echo off
setlocal
chcp 65001 >nul
title Encore
cd /d "%~dp0"
if exist "runtime\python.exe" (
    set "PYTHONNOUSERSITE=1"
    set "PYTHONPATH="
    set "PYTHONHOME="
    "runtime\python.exe" -X utf8 start.py %*
) else if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" -X utf8 start.py %*
) else (
    where py >nul 2>nul
    if errorlevel 1 (
        python -X utf8 start.py %*
    ) else (
        py -3 -X utf8 start.py %*
    )
)
if errorlevel 1 (
    echo Please install Python 3.11+ or see README.md for troubleshooting.
    pause
    exit /b 1
)
