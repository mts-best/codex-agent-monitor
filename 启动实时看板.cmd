@echo off
setlocal
cd /d "%~dp0"
title Codex Live Monitor
where python.exe >nul 2>&1
if errorlevel 1 (
    py -3 -B -X utf8 board.py
) else (
    python -B -X utf8 board.py
)
if errorlevel 1 pause
endlocal
