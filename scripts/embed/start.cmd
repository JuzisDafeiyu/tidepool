@echo off
rem Start local embedding server (Ollama compatible: /api/embed, /api/embeddings).
rem Default port 11435 -- 11434 is taken by the local VLM server (scripts\vlm\server.py).
rem Override with EMBED_PYTHON / EMBED_MODEL / EMBED_PORT / EMBED_DEVICE.
rem NOTE: keep this file ASCII + CRLF, or cmd will mangle the comments.
setlocal
set "PY=%EMBED_PYTHON%"
if "%PY%"=="" set "PY=D:\Comfy-Desktop\Python312\python.exe"

if not exist "%PY%" (
  echo [embed] python not found: %PY%
  echo [embed] set EMBED_PYTHON to a python with torch + transformers
  exit /b 1
)

set "PYTHONIOENCODING=utf-8"
rem HuggingFace direct is unstable here; use the mirror unless EMBED_MODEL points at a local dir.
set "HF_ENDPOINT=https://hf-mirror.com"
rem Keep the HF cache off C: (bge-m3 is ~2.2G). Xet is 401 on the mirror, so disable it.
if "%HF_HOME%"=="" set "HF_HOME=E:\hf-cache"
set "HF_HUB_DISABLE_XET=1"
rem Default model: bge-small-zh-v1.5 (512 dims). Switch to BAAI/bge-m3 via EMBED_MODEL;
rem the vector index rebuilds automatically when dims change.
if "%EMBED_MODEL%"=="" set "EMBED_MODEL=BAAI/bge-small-zh-v1.5"
"%PY%" "%~dp0server.py" %*
