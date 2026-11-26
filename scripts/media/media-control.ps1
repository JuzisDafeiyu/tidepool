# 控制 Windows 当前媒体会话（SMTC）
# 用法：powershell -File media-control.ps1 -Action playpause|play|pause|next|previous
# 输出：一行 JSON，{"ok":true,"action":"next"} 或 {"ok":false,"error":"..."}
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('play', 'pause', 'playpause', 'next', 'previous')]
  [string]$Action
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and
      $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

  function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
  }

  $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $manager = Await ($managerType::RequestAsync()) $managerType
  $session = $manager.GetCurrentSession()

  if ($null -eq $session) {
    '{"ok":false,"error":"no active media session"}'
    exit 0
  }

  switch ($Action) {
    'play'      { $task = $session.TryPlayAsync() }
    'pause'     { $task = $session.TryPauseAsync() }
    'playpause' { $task = $session.TryTogglePlayPauseAsync() }
    'next'      { $task = $session.TrySkipNextAsync() }
    'previous'  { $task = $session.TrySkipPreviousAsync() }
  }

  $value = Await ($task) ([bool])
  "{`"ok`":$($value.ToString().ToLower()),`"action`":`"$Action`"}"
}
catch {
  $message = $_.Exception.Message -replace '"', "'"
  "{`"ok`":false,`"error`":`"$message`"}"
}
