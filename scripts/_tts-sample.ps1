# ASCII-only on purpose: PS 5.1 reads BOM-less scripts as ANSI, Chinese literals would be garbled.
Add-Type -AssemblyName System.Speech

$codes = @(0x4ECA, 0x5929, 0x5929, 0x6C14, 0x4E0D, 0x9519, 0xFF0C, 0x665A, 0x4E0A, 0x4E00, 0x8D77, 0x53BB, 0x5403, 0x706B, 0x9505, 0x5427)
$text = -join ($codes | ForEach-Object { [char]$_ })

$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
$speaker.SelectVoice('Microsoft Huihui Desktop')
# 16k mono 16bit: 和 QQ 语音一致的采样率，省得后面重采样
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$out = Join-Path (Get-Location) 'data\voice-test.wav'
$speaker.SetOutputToWaveFile($out, $format)
$speaker.Speak($text)
$speaker.Dispose()
Write-Output ("saved: " + $out)
