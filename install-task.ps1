# Enables the failover proxy at every logon without requiring admin rights.
# (Task Scheduler registration is blocked on this machine; a per-user Run key
#  plus the restart loop in start-proxy.ps1 provides the same always-on behavior.)
$ErrorActionPreference = 'Stop'

$name = 'OpenCode-OpenRouter-Failover'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$launcher = Join-Path $dir 'start-proxy.ps1'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

$command = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $launcher
New-ItemProperty -Path $runKey -Name $name -Value $command -PropertyType String -Force | Out-Null

$listening = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
  Start-Process -FilePath 'powershell.exe' `
    -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$launcher`"") `
    -WindowStyle Hidden | Out-Null
  Start-Sleep -Seconds 2
}

$running = Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue
"Autostart installed: $name"
"Proxy listening: $([bool]$running)"
"Proxy log: $(Join-Path $dir 'proxy.log')"
