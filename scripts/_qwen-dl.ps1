$ErrorActionPreference = 'Continue'

$base = 'https://modelscope.cn/models/Comfy-Org/Qwen-Image_ComfyUI/resolve/master/split_files'
$root = 'D:\Comfy-Desktop\ComfyUI\models'

$files = @(
  @{ u = "$base/diffusion_models/qwen_image_fp8_e4m3fn.safetensors"; o = "$root\diffusion_models\qwen_image_fp8_e4m3fn.safetensors" },
  @{ u = "$base/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors"; o = "$root\text_encoders\qwen_2.5_vl_7b_fp8_scaled.safetensors" },
  @{ u = "$base/vae/qwen_image_vae.safetensors"; o = "$root\vae\qwen_image_vae.safetensors" }
)

$chunk = 2147483648
$maxParallel = 6

foreach ($f in $files) {
  $probe = curl.exe -sL -r 0-0 -D - -o NUL --max-time 40 $f.u
  $len = 0
  foreach ($line in $probe) {
    if ($line -match '(?i)^content-range:\s*bytes\s+\d+-\d+/(\d+)') { $len = [int64]$Matches[1] }
  }
  if ($len -le 0) { Write-Output "SKIP no size: $($f.u)"; continue }

  $leaf = Split-Path $f.o -Leaf
  if ((Test-Path -LiteralPath $f.o) -and (Get-Item -LiteralPath $f.o).Length -eq $len) {
    Write-Output ('ALREADY {0} {1}' -f $leaf, $len)
    continue
  }

  $tmp = Join-Path (Split-Path $f.o) ('.dl2-' + $leaf)
  if (Test-Path -LiteralPath $tmp) { Get-ChildItem $tmp -File | Remove-Item -Force -ErrorAction SilentlyContinue }
  else { New-Item -ItemType Directory -Path $tmp | Out-Null }
  Remove-Item -LiteralPath $f.o -Force -ErrorAction SilentlyContinue

  $n = [math]::Ceiling($len / $chunk)
  if ($n -lt 1) { $n = 1 }
  Write-Output ('START {0} {1}GB parts={2}' -f $leaf, [math]::Round($len / 1GB, 2), $n)

  for ($i = 0; $i -lt $n; $i++) {
    $s = [int64]$i * $chunk
    $e = [math]::Min($len - 1, $s + $chunk - 1)
    $part = Join-Path $tmp ('part_{0:D3}' -f $i)
    Start-Process -FilePath 'curl.exe' -ArgumentList @('-sL', '--retry', '5', '-r', "$s-$e", '-o', $part, $f.u) -WindowStyle Hidden
    while ((Get-Process curl -ErrorAction SilentlyContinue).Count -ge $maxParallel) { Start-Sleep -Seconds 2 }
  }

  while ((Get-Process curl -ErrorAction SilentlyContinue).Count -gt 0) {
    Start-Sleep -Seconds 10
    $got = (Get-ChildItem $tmp -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
    Write-Output ('  .. {0} {1}/{2}GB' -f $leaf, [math]::Round($got / 1GB, 2), [math]::Round($len / 1GB, 2))
  }

  $parts = Get-ChildItem $tmp -Filter 'part_*' | Sort-Object Name
  $expr = ($parts | ForEach-Object { $_.FullName }) -join '+'
  cmd.exe /c "copy /b $expr `"$($f.o)`"" | Out-Null
  $size = (Get-Item -LiteralPath $f.o).Length
  Write-Output ('DONE {0} {1} / {2}' -f $leaf, $size, $len)
}

Write-Output 'ALL DONE'
