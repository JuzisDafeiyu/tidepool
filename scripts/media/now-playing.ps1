# 读取 Windows 当前正在播放的媒体信息（SMTC）
# 输出：一行 JSON。没有播放器时输出 {"playing":false}
# 用途：Node 侧用子进程调用，拿歌名/歌手/进度/播放状态，不需要登录任何账号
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
    '{"playing":false}'
    exit 0
  }

  $propsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
  $props = Await ($session.TryGetMediaPropertiesAsync()) $propsType
  $playback = $session.GetPlaybackInfo()
  $timeline = $session.GetTimelineProperties()

  $result = [ordered]@{
    playing    = ($playback.PlaybackStatus -eq 'Playing')
    status     = [string]$playback.PlaybackStatus
    title      = [string]$props.Title
    artist     = [string]$props.Artist
    album      = [string]$props.AlbumTitle
    position   = [math]::Round($timeline.Position.TotalSeconds, 1)
    duration   = [math]::Round($timeline.EndTime.TotalSeconds, 1)
    app        = [string]$session.SourceAppUserModelId
  }

  $result | ConvertTo-Json -Compress
}
catch {
  $message = $_.Exception.Message -replace '"', "'"
  "{`"playing`":false,`"error`":`"$message`"}"
}
