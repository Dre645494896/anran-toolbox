@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20.11 or later is required.
  pause
  exit /b 1
)
if exist .env (
  node --env-file=.env server.mjs
) else (
  node server.mjs
)
pause
