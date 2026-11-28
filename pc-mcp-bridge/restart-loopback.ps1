$log = 'C:\Users\One\pc-mcp-bridge\restart-loopback.log'
function L($m) { "$(Get-Date -Format o) $m" | Out-File -FilePath $log -Append -Encoding utf8 }

L 'helper start'
Start-Sleep -Seconds 2

try { taskkill.exe /PID 9480 /T /F 2>&1 | Out-Null; L 'killed pid 9480' }
catch { L "kill failed: $($_.Exception.Message)" }

Start-Sleep -Seconds 4

# Rotation: dropping the persisted token list invalidates every issued token at once.
$tokenFile = Join-Path $env:APPDATA 'pc-mcp-bridge\session_token'
if (Test-Path $tokenFile) { Remove-Item $tokenFile -Force -ErrorAction SilentlyContinue; L 'token file removed' }
else { L 'no token file to remove' }

# Bind loopback only; same permission posture as the elevated launcher.
$env:PC_BRIDGE_FULL_ACCESS = '1'
$env:PC_BRIDGE_FULL_ACCESS_CONFIRM = '0'
$env:PC_BRIDGE_PERMISSION_MODE = 'dontAsk'
$env:PC_BRIDGE_HOST = '127.0.0.1'

Start-Process -FilePath 'C:\Users\One\pc-mcp-bridge\pc-agent\venv\Scripts\python.exe' `
    -ArgumentList 'server.py' `
    -WorkingDirectory 'C:\Users\One\pc-mcp-bridge\pc-agent' `
    -RedirectStandardOutput 'C:\Users\One\pc-mcp-bridge\bridge-server-loopback.log' `
    -RedirectStandardError 'C:\Users\One\pc-mcp-bridge\bridge-server-loopback.err.log' `
    -WindowStyle Hidden

L 'server start requested'
