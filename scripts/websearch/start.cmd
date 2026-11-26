@echo off
rem Start local web-search service (DeepSeek-compatible /v1/tools/search & /fetch).
rem Logs go to logs\websearch.log; close the window or Ctrl+C to stop.
setlocal
cd /d "%~dp0..\.."

if not exist "logs" mkdir "logs"

echo [websearch] starting on http://127.0.0.1:38090 ...
npx tsx scripts\websearch\server.ts >> logs\websearch.log 2>&1
