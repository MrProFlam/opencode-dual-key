# Launches the failover proxy with output redirected to service.log.
# Restarts it automatically if it exits. Used by autostart; can also run manually.
$ErrorActionPreference = 'Continue'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$node = (Get-Command node.exe -ErrorAction Stop).Source
$script = Join-Path $dir 'server.js'
$log = Join-Path $dir 'service.log'

while ($true) {
  try {
    & $node $script *>> $log
  } catch {
    "start-proxy error: $_" *>> $log
  }
  Start-Sleep -Seconds 3
}
