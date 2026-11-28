@echo off
REM Local Model Mayhem - start all local services.
start "AirLLM Control Panel" cmd /k "cd /d "%~dp0..\airllm" && python interface\server.py"
start "Local Models App" cmd /k "cd /d "%~dp0..\local-models-app" && python shell_server.py"
start "AlterEgo Bridge" cmd /k ""%~dp0..\pc-mcp-bridge\start-loopback.bat""
start "MCP3 proxy" cmd /k "cd /d "%~dp0..\local-models-app" && python mcpn_proxy.py"
echo.
echo Started:
echo   Flask panel:   http://127.0.0.1:8770
echo   React shell:   http://127.0.0.1:3210
echo   MCP3 proxy:    127.0.0.1:8090
echo   AlterEgo:      127.0.0.1:8765
echo.
