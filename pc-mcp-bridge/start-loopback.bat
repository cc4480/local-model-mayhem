@echo off
set PC_BRIDGE_FULL_ACCESS=1
set PC_BRIDGE_FULL_ACCESS_CONFIRM=0
set PC_BRIDGE_PERMISSION_MODE=dontAsk
set PC_BRIDGE_HOST=127.0.0.1
cd /d "%~dp0pc-agent"
"%~dp0pc-agent\venv\Scripts\python.exe" server.py
