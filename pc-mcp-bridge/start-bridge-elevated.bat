@echo off
set PYTHONUNBUFFERED=1
set PC_BRIDGE_FULL_ACCESS=1
set PC_BRIDGE_FULL_ACCESS_CONFIRM=0
set PC_BRIDGE_PERMISSION_MODE=dontAsk
cd /d C:\Users\one\pc-mcp-bridge\pc-agent
"C:\Users\one\pc-mcp-bridge\pc-agent\venv\Scripts\python.exe" server.py >> "C:\Users\one\pc-mcp-bridge\bridge-server.log" 2>&1