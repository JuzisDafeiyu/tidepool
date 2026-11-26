param(
  [string]$Asar = "D:\deepseek\resources\app.asar",
  [string]$Bak  = "D:\deepseek\resources\app.asar.bak-20261117",
  [string]$Exe  = "D:\deepseek\DeepSeek Harness.exe",
  [string]$LogDir = "D:\Awork\bot\juzi-s_dafeiyu_OvO\data\xi-logs",
  [string]$Out  = "D:\Awork\bot\juzi-s_dafeiyu_OvO\data\logs\asar-watchdog.log",
  [int]$WaitSeconds = 110
)

# Watchdog after swapping app.asar: if the host does not come back, restore the backup and relaunch.
function Note([string]$msg) {
  $line = "[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg
  Add-Content -Path $Out -Value $line -Encoding utf8
}

$today = Get-Date -Format "yyyyMMdd"
$log = Join-Path $LogDir ("xi-" + $today + ".log")
if (-not (Test-Path $log)) {
  $latest = Get-ChildItem $LogDir -Filter "*.log" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $log = $latest.FullName
}
$baseline = (Get-Item $log).Length
Note ("watch start, log=" + $log + ", baseline=" + $baseline + ", wait=" + $WaitSeconds + "s")
Start-Sleep -Seconds $WaitSeconds

$now = (Get-Item $log).Length
if ($now -gt $baseline) {
  Note ("host looks back: log grew by " + ($now - $baseline) + " bytes, leave it alone")
  exit 0
}

Note "log did not grow, assume host failed to boot: restore backup asar then relaunch"
try {
  Copy-Item $Bak $Asar -Force
  Note "restore done"
} catch {
  Note ("restore failed: " + $_.Exception.Message)
}
try {
  Start-Process $Exe
  Note "relaunched with backup asar"
} catch {
  Note ("relaunch failed: " + $_.Exception.Message)
}