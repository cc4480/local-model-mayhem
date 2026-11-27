# bridge-watchdog.ps1 - silent self-heal for the AlterEgo bridge.
# Probes the bridge; if two probes fail, kills stale server processes
# and relaunches via WMI. Runs in Session 0 (S4U task): no window,
# no messages. Log: bridge-watchdog.log (repairs only).

$ErrorActionPreference = 'SilentlyContinue'
$logPath = 'C:\Users\one\pc-mcp-bridge\bridge-watchdog.log'

function Test-Bridge {
    foreach ($u in @('http://100.104.33.79:8765/', 'http://127.0.0.1:8765/')) {
        try {
            $r = Invoke-WebRequest -Uri $u -TimeoutSec 4 -UseBasicParsing
            if ($r.StatusCode -eq 401) { return $true }
        } catch {
            if ($_.Exception.Response -and ([int]$_.Exception.Response.StatusCode) -eq 401) { return $true }
        }
    }
    return $false
}

if (Test-Bridge) { exit 0 }
Start-Sleep -Seconds 15
if (Test-Bridge) { exit 0 }

Add-Content $logPath ("{0} bridge down after two probes - repairing" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
    Where-Object { $_.CommandLine -like '*pc-agent*server.py*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 3
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c "C:\Users\one\pc-mcp-bridge\start-bridge-elevated.bat"' } | Out-Null
Add-Content $logPath ("{0} relaunch issued" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
exit 0
