# Used by start.bat and start-cloud.bat. Stops an old copy of OUR server, so new code is never hidden behind it.
# Exit code: 0 = start both servers, 10 = the test page is already served (start only the AI server),
#            1 = another program uses the AI server's port.
param([int]$ServerPort = 8000, [int]$PagePort = 5500)

function Get-Owner([int]$Port) {
    $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" }
}
function Test-OurServer($Proc) {
    $Proc -and $Proc.Name -in 'python.exe', 'cmd.exe' -and
        $Proc.CommandLine -match "uvicorn app:app --app-dir server .*--port $ServerPort\b"
}

$owner = Get-Owner $ServerPort
if ($owner) {
    if (-not (Test-OurServer $owner)) {
        Write-Host "Port $ServerPort is used by another program ($($owner.Name), process $($owner.ProcessId)). Close it, then try again."
        exit 1
    }
    Write-Host 'Stopping the old server...'
    # The server, then the Python launcher and the window it was started from.
    for ($i = 0; $i -lt 4 -and (Test-OurServer $owner); $i++) {
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.ParentProcessId)"
        Stop-Process -Id $owner.ProcessId -Force -Confirm:$false -ErrorAction SilentlyContinue
        $owner = $parent
    }
    for ($i = 0; $i -lt 20 -and (Get-Owner $ServerPort); $i++) { Start-Sleep -Milliseconds 250 }
    if (Get-Owner $ServerPort) { Write-Host "The old server on port $ServerPort did not stop. Close its window."; exit 1 }
}

$page = Get-Owner $PagePort
if ($page) {
    if ($page.CommandLine -notmatch 'http\.server.*test-site') {
        Write-Host "Note: port $PagePort is used by another program, so the test page was not started."
    }
    exit 10
}
exit 0
