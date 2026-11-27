@echo off
REM Local Model Mayhem - start both local apps.
start "AirLLM Control Panel" cmd /k "cd /d "%~dp0..\airllm" && python interface\server.py"
start "Local Models App" cmd /k "cd /d "%~dp0..\local-models-app" && node server.mjs"
echo.
echo Started:
echo   Flask panel:  http://127.0.0.1:8770
echo   React shell:  http://127.0.0.1:3210
echo.
