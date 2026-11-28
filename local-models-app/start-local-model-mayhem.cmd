@echo off
setlocal
set "PY=C:\Users\One\AppData\Local\Programs\Python\Python313\python.exe"
set "AIR=C:\Users\One\airllm\interface"
set "APP=C:\Users\One\local-models-app"
set "LOG=%LOCALAPPDATA%\hermes\cache\scratch"

netstat -ano | findstr /R /C:"127.0.0.1:8770 .*LISTENING" >nul
if errorlevel 1 (
  start "" /min "%PY%" -u "%AIR%\server.py" > "%LOG%\flask-panel.log" 2>&1
  timeout /t 2 /nobreak >nul
)

netstat -ano | findstr /R /C:"127.0.0.1:3210 .*LISTENING" >nul
if errorlevel 1 (
  start "" /min cmd /c "cd /d "%APP%" && node server.mjs >> "%LOG%\local-models-server.log" 2>&1"
)

echo Local Model Mayhem started.
echo   Panel: http://127.0.0.1:8770/
echo   Studio: http://127.0.0.1:3210/
