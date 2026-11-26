@echo off
rem Restart helper: run scripts\dsh-restart.mjs with a real node, detached from the harness tree.
rem
rem Why not the harness exe: processes created via WMI do not inherit env vars, so DSH_EXE never arrives,
rem and the hard-coded fallback "D:\deepseek\DeepSeek Harness.exe" does not exist on this machine
rem (20261117: WMI started cmd but not the exe -> silent failure, looked like "no restart at all").
rem Node lives at a plain-ASCII path, so this file stays ASCII-only on purpose: cmd mis-parses UTF-8
rem bytes in comments (and chcp inside a script would re-parse the remaining lines wrongly).
setlocal
set "NODE=%NODE_EXE%"
if not defined NODE if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"
if not defined NODE set "NODE=node"

if not exist "%~dp0dsh-restart.mjs" (
  echo [%DATE% %TIME%] restart script missing: %~dp0dsh-restart.mjs>> "%~dp0..\data\logs\dsh-restart.log"
  exit /b 1
)

"%NODE%" "%~dp0dsh-restart.mjs" %*
exit /b %ERRORLEVEL%