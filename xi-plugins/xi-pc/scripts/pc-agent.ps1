<#
  PC agent: the only place that touches Windows UI.

  Design:
    - One process per action, no daemon. Node spawns this script with -Action.
    - DPI aware at startup, otherwise screenshots and clicks drift on scaled displays.
    - Output is always a single JSON line on stdout (UTF-8), so Node can parse it.
    - All strings are ASCII here on purpose: PowerShell 5.1 reads BOM-less files as ANSI,
      which would corrupt Chinese literals. Chinese text is passed as a parameter instead.

  Actions:
    info                      screen size / dpi / user / os
    screenshot -Out <path>    full virtual screen -> png
    click   -X -Y [-Button left|right] [-Count n]   physical pixels
    move    -X -Y             physical pixels
    scroll  -X -Y -Delta      positive = scroll down
    drag    -X1 -Y1 -X2 -Y2
    key     -Keys "ctrl+shift+s"
    type    -Text "..."       via clipboard + ctrl+v (unicode safe)
    clipboard-get
    clipboard-set -Text "..."
    windows                   list visible windows with rect
    foreground                the window that has focus right now (+ idle seconds)
    focus   -Title "..."      match title or process name
    processes [-Filter "..."]
#>

param(
  [string]$Action = 'info',
  [string]$Out = '',
  [int]$X = 0,
  [int]$Y = 0,
  [int]$X2 = 0,
  [int]$Y2 = 0,
  [string]$Button = 'left',
  [int]$Count = 1,
  [int]$Delta = 0,
  [string]$Keys = '',
  [string]$Text = '',
  [string]$Title = '',
  [string]$Filter = '',
  [string]$Target = '',
  # 37 号：媒体键（volume_up / volume_down / mute / play_pause / next / prev）
  [string]$Media = '',
  [int]$Steps = 1
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class PcNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
}
"@

[void][PcNative]::SetProcessDPIAware()
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$MOUSEEVENTF_MOVE = 0x0001
$MOUSEEVENTF_LEFTDOWN = 0x0002
$MOUSEEVENTF_LEFTUP = 0x0004
$MOUSEEVENTF_RIGHTDOWN = 0x0008
$MOUSEEVENTF_RIGHTUP = 0x0010
$MOUSEEVENTF_WHEEL = 0x0800
$KEYEVENTF_KEYUP = 0x0002
$SW_RESTORE = 9

function Out-Json($obj) {
  $obj | ConvertTo-Json -Compress -Depth 6
}


function Get-VirtualScreen {
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  return @{ x = $vs.X; y = $vs.Y; width = $vs.Width; height = $vs.Height }
}

function Get-KeyCode([string]$name) {
  $key = $name.Trim().ToLower()
  $map = @{
    'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B;
    'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B;
    'space' = 0x20; 'backspace' = 0x08; 'delete' = 0x2E; 'insert' = 0x2D;
    'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27;
    'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22;
    'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75;
    'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B;
  }
  if ($map.ContainsKey($key)) { return [byte]$map[$key] }
  if ($key.Length -eq 1) { return [byte][int][char]$key.ToUpper() }
  throw "unknown key: $name"
}

function Send-Keys([string]$combo) {
  $parts = $combo -split '\+'
  $codes = @()
  foreach ($p in $parts) { $codes += (Get-KeyCode $p) }

  foreach ($c in $codes) { [PcNative]::keybd_event($c, 0, 0, [UIntPtr]::Zero) }
  Start-Sleep -Milliseconds 40
  for ($i = $codes.Count - 1; $i -ge 0; $i--) {
    [PcNative]::keybd_event($codes[$i], 0, $KEYEVENTF_KEYUP, [UIntPtr]::Zero)
  }
}

# 37 号：媒体键。用虚拟键而不是 CoreAudio——不动输出设备、不改系统设置，
# 最接近「人按一下键盘上的音量键」，而且**不需要窗口焦点**。
function Invoke-Media([string]$name, [int]$times) {
  $map = @{
    'volume_up'   = 0xAF
    'volume_down' = 0xAE
    'mute'        = 0xAD
    'play_pause'  = 0xB3
    'next'        = 0xB0
    'prev'        = 0xB1
  }
  $key = $name.Trim().ToLower()
  if (-not $map.ContainsKey($key)) { throw "unknown media action: $name" }
  $vk = [byte]$map[$key]
  $count = [math]::Max(1, [math]::Min(10, $times))
  for ($i = 0; $i -lt $count; $i++) {
    [PcNative]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [PcNative]::keybd_event($vk, 0, $KEYEVENTF_KEYUP, [UIntPtr]::Zero)
    if ($count -gt 1) { Start-Sleep -Milliseconds 60 }
  }
  return $count
}

function Invoke-Click([int]$px, [int]$py, [string]$btn, [int]$times) {
  [void][PcNative]::SetCursorPos($px, $py)
  Start-Sleep -Milliseconds 60
  $down = $MOUSEEVENTF_LEFTDOWN
  $up = $MOUSEEVENTF_LEFTUP
  if ($btn -eq 'right') { $down = $MOUSEEVENTF_RIGHTDOWN; $up = $MOUSEEVENTF_RIGHTUP }
  for ($i = 0; $i -lt $times; $i++) {
    [PcNative]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
    [PcNative]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
    if ($times -gt 1) { Start-Sleep -Milliseconds 80 }
  }
}

try {
  switch ($Action.ToLower()) {
    'info' {
      $vs = Get-VirtualScreen
      $os = [System.Environment]::OSVersion.VersionString
      Out-Json @{
        ok = $true
        screen = $vs
        dpiAware = $true
        user = [System.Environment]::UserName
        machine = [System.Environment]::MachineName
        os = $os
        powershell = $PSVersionTable.PSVersion.ToString()
      }
    }

    'idle' {
      # 键鼠最后一次操作距今多久：只读，不碰任何内容（SELF_UPDATE 8.4 / PRESENCE 11 章）
      $info = New-Object PcNative+LASTINPUTINFO
      $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info)
      if (-not [PcNative]::GetLastInputInfo([ref]$info)) {
        Out-Json @{ ok = $false; error = 'GetLastInputInfo 调用失败' }
        break
      }
      $elapsed = ([PcNative]::GetTickCount() - $info.dwTime) / 1000.0
      if ($elapsed -lt 0) { $elapsed = 0 }
      Out-Json @{ ok = $true; idleSeconds = [math]::Round($elapsed, 1) }
    }

    'foreground' {
      # The window with focus right now: title + process name, plus idle seconds.
      # Read-only and text-only: no screen capture, no content reading.
      $hwnd = [PcNative]::GetForegroundWindow()
      $title = ''
      $procName = ''
      $procId = 0
      if ($hwnd -ne [IntPtr]::Zero) {
        $sb = New-Object System.Text.StringBuilder 512
        if ([PcNative]::GetWindowTextW($hwnd, $sb, 512) -gt 0) { $title = $sb.ToString() }
        [void][PcNative]::GetWindowThreadProcessId($hwnd, [ref]$procId)
        if ($procId -gt 0) {
          try { $procName = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { $procName = '' }
        }
      }
      $info = New-Object PcNative+LASTINPUTINFO
      $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info)
      $idle = -1
      if ([PcNative]::GetLastInputInfo([ref]$info)) {
        $idle = [math]::Round(([PcNative]::GetTickCount() - $info.dwTime) / 1000.0, 1)
        if ($idle -lt 0) { $idle = 0 }
      }
      Out-Json @{ ok = $true; title = $title; process = $procName; pid = $procId; idleSeconds = $idle }
    }

    'screenshot' {
      if (-not $Out) { throw 'screenshot needs -Out' }
      $vs = Get-VirtualScreen
      $bmp = New-Object System.Drawing.Bitmap $vs.width, $vs.height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $g.CopyFromScreen($vs.x, $vs.y, 0, 0, (New-Object System.Drawing.Size $vs.width, $vs.height))
        $dir = Split-Path -Parent $Out
        if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      } finally {
        $g.Dispose()
        $bmp.Dispose()
      }
      Out-Json @{ ok = $true; path = $Out; width = $vs.width; height = $vs.height }
    }

    'click' {
      Invoke-Click $X $Y $Button $Count
      Out-Json @{ ok = $true; x = $X; y = $Y; button = $Button; count = $Count }
    }

    'move' {
      [void][PcNative]::SetCursorPos($X, $Y)
      Out-Json @{ ok = $true; x = $X; y = $Y }
    }

    'scroll' {
      [void][PcNative]::SetCursorPos($X, $Y)
      Start-Sleep -Milliseconds 60
      [PcNative]::mouse_event($MOUSEEVENTF_WHEEL, 0, 0, [uint32]$Delta, [UIntPtr]::Zero)
      Out-Json @{ ok = $true; x = $X; y = $Y; delta = $Delta }
    }

    'drag' {
      [void][PcNative]::SetCursorPos($X, $Y)
      Start-Sleep -Milliseconds 80
      [PcNative]::mouse_event($MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 80
      $steps = 12
      for ($i = 1; $i -le $steps; $i++) {
        $nx = [int]($X + (($X2 - $X) * $i / $steps))
        $ny = [int]($Y + (($Y2 - $Y) * $i / $steps))
        [void][PcNative]::SetCursorPos($nx, $ny)
        Start-Sleep -Milliseconds 25
      }
      [PcNative]::mouse_event($MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      Out-Json @{ ok = $true; from = @($X, $Y); to = @($X2, $Y2) }
    }

    'key' {
      if (-not $Keys) { throw 'key needs -Keys' }
      Send-Keys $Keys
      Out-Json @{ ok = $true; keys = $Keys }
    }

    'media' {
      if (-not $Media) { throw 'media needs -Media' }
      $pressed = Invoke-Media $Media $Steps
      Out-Json @{ ok = $true; action = $Media.ToLower(); steps = $pressed }
    }

    'type' {
      if (-not $Text) { throw 'type needs -Text' }
      $old = $null
      try { $old = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch { }

      # PS 5.1 的 Set-Clipboard 经常抛「operation did not succeed」，但内容其实写进去了：
      # 这里吞掉异常，用读回校验代替。
      try { Set-Clipboard -Value $Text -ErrorAction Stop } catch { }
      Start-Sleep -Milliseconds 100
      $check = ''
      try { $check = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch { }
      if ($check -ne $Text) { throw 'clipboard write failed (cannot type unicode)' }

      Send-Keys 'ctrl+v'
      Start-Sleep -Milliseconds 120
      if ($null -ne $old) {
        try { Set-Clipboard -Value $old -ErrorAction Stop } catch { }
      }
      Out-Json @{ ok = $true; length = $Text.Length }
    }

    'clipboard-get' {
      $value = Get-Clipboard -Raw -ErrorAction SilentlyContinue
      if ($null -eq $value) { $value = '' }
      Out-Json @{ ok = $true; text = $value }
    }

    'clipboard-set' {
      try { Set-Clipboard -Value $Text -ErrorAction Stop } catch { }
      Start-Sleep -Milliseconds 60
      $check = ''
      try { $check = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch { }
      if ($check -ne $Text) { throw 'clipboard write failed' }
      Out-Json @{ ok = $true; length = $Text.Length }
    }

    'windows' {
      $list = @()
      foreach ($p in Get-Process) {
        if (-not $p.MainWindowHandle -or $p.MainWindowHandle -eq 0) { continue }
        if (-not $p.MainWindowTitle) { continue }
        $rect = New-Object PcNative+RECT
        $hasRect = [PcNative]::GetWindowRect($p.MainWindowHandle, [ref]$rect)
        $list += @{
          pid = $p.Id
          process = $p.ProcessName
          title = $p.MainWindowTitle
          x = $(if ($hasRect) { $rect.Left } else { 0 })
          y = $(if ($hasRect) { $rect.Top } else { 0 })
          width = $(if ($hasRect) { $rect.Right - $rect.Left } else { 0 })
          height = $(if ($hasRect) { $rect.Bottom - $rect.Top } else { 0 })
        }
      }
      Out-Json @{ ok = $true; count = $list.Count; windows = $list }
    }

    'focus' {
      if (-not $Title) { throw 'focus needs -Title' }
      $pattern = $Title.ToLower()
      # 变量名不能叫 $target：param 里有 [string]$Target，赋值会被强转成字符串，句柄就成空的了
      $winner = $null
      $fallback = $null
      foreach ($proc in Get-Process) {
        if (-not $proc.MainWindowHandle -or $proc.MainWindowHandle -eq 0) { continue }
        $titleText = ''
        if ($proc.MainWindowTitle) { $titleText = $proc.MainWindowTitle.ToLower() }
        if ($titleText.Contains($pattern)) { $winner = $proc; break }
        if (-not $fallback -and $proc.ProcessName.ToLower().Contains($pattern)) { $fallback = $proc }
      }
      if (-not $winner) { $winner = $fallback }
      if (-not $winner) { Out-Json @{ ok = $false; error = 'window not found' }; exit 0 }

      $handle = $winner.MainWindowHandle
      [void][PcNative]::ShowWindow($handle, $SW_RESTORE)
      Start-Sleep -Milliseconds 80
      [void][PcNative]::SetForegroundWindow($handle)
      Start-Sleep -Milliseconds 150

      # 有前台锁定时 SetForegroundWindow 会静默失败：再试一次老 API，然后老实回报有没有到前台
      if ([PcNative]::GetForegroundWindow() -ne $handle) {
        [void][PcNative]::SwitchToThisWindow($handle, $true)
        Start-Sleep -Milliseconds 200
      }
      $foreground = ([PcNative]::GetForegroundWindow() -eq $handle)

      Out-Json @{
        ok = $true
        foreground = $foreground
        pid = $winner.Id
        process = $winner.ProcessName
        title = $winner.MainWindowTitle
      }
    }

    'minimize' {
      if (-not $Title) { throw 'minimize needs -Title' }
      $pattern = $Title.ToLower()
      $winner = $null
      $fallback = $null
      foreach ($proc in Get-Process) {
        if (-not $proc.MainWindowHandle -or $proc.MainWindowHandle -eq 0) { continue }
        $titleText = ''
        if ($proc.MainWindowTitle) { $titleText = $proc.MainWindowTitle.ToLower() }
        if ($titleText.Contains($pattern)) { $winner = $proc; break }
        if (-not $fallback -and $proc.ProcessName.ToLower().Contains($pattern)) { $fallback = $proc }
      }
      if (-not $winner) { $winner = $fallback }
      if (-not $winner) { Out-Json @{ ok = $false; error = 'window not found' }; exit 0 }
      [void][PcNative]::ShowWindow($winner.MainWindowHandle, 6)
      Start-Sleep -Milliseconds 120
      Out-Json @{ ok = $true; pid = $winner.Id; process = $winner.ProcessName; title = $winner.MainWindowTitle }
    }

    'restore' {
      if (-not $Title) { throw 'restore needs -Title' }
      $pattern = $Title.ToLower()
      $winner = $null
      $fallback = $null
      foreach ($proc in Get-Process) {
        if (-not $proc.MainWindowHandle -or $proc.MainWindowHandle -eq 0) { continue }
        $titleText = ''
        if ($proc.MainWindowTitle) { $titleText = $proc.MainWindowTitle.ToLower() }
        if ($titleText.Contains($pattern)) { $winner = $proc; break }
        if (-not $fallback -and $proc.ProcessName.ToLower().Contains($pattern)) { $fallback = $proc }
      }
      if (-not $winner) { $winner = $fallback }
      if (-not $winner) { Out-Json @{ ok = $false; error = 'window not found' }; exit 0 }
      [void][PcNative]::ShowWindow($winner.MainWindowHandle, $SW_RESTORE)
      Start-Sleep -Milliseconds 120
      Out-Json @{ ok = $true; pid = $winner.Id; process = $winner.ProcessName; title = $winner.MainWindowTitle }
    }

    'open' {
      if (-not $Target) { throw 'open needs -Target' }
      Start-Process -FilePath $Target
      Out-Json @{ ok = $true; target = $Target }
    }

    'processes' {
      $list = @()
      foreach ($p in Get-Process) {
        $name = $p.ProcessName
        if ($Filter -and -not $name.ToLower().Contains($Filter.ToLower())) { continue }
        $list += @{ pid = $p.Id; name = $name; memoryMb = [int]($p.WorkingSet64 / 1MB) }
      }
      Out-Json @{ ok = $true; count = $list.Count; processes = $list }
    }

    default { throw "unknown action: $Action" }
  }
} catch {
  Out-Json @{ ok = $false; error = $_.Exception.Message }
  exit 0
}
