@echo off
cd /d "%~dp0.."
if exist "models\bge-m3.gguf" (
  node --env-file-if-exists=.env scripts\bge-server.ts
  exit /b
)
where.exe ollama >nul 2>nul || exit /b 1
ollama serve
