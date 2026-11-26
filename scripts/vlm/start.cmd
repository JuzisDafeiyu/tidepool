@echo off
rem Start local VLM server (OpenAI + Ollama compatible).
rem Needs a python with torch + transformers; override with VLM_PYTHON.
setlocal
set "PY=%VLM_PYTHON%"
if "%PY%"=="" set "PY=D:\Comfy-Desktop\Python312\python.exe"

if not exist "%PY%" (
  echo [vlm] python not found: %PY%
  echo [vlm] set VLM_PYTHON to a python with torch + transformers
  exit /b 1
)

set "PYTHONIOENCODING=utf-8"
"%PY%" "%~dp0server.py" --model data/models/Qwen3-VL-4B-Instruct --port 11434 %*
