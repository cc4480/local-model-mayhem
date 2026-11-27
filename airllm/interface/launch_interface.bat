@echo off
cd /d "%~dp0.."
start "" http://127.0.0.1:8770
"%~dp0..\.venv\Scripts\python.exe" -u interface\server.py
pause
