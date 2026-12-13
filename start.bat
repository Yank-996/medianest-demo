@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title MediaNest

set "NODE=%~dp0runtime\bin\node.exe"
if exist "%NODE%" goto run
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node runtime not found.
  echo Put node.exe in runtime\bin, or install Node.js 22 or newer.
  pause
  exit /b 1
)
set "NODE=node"

:run
echo Starting MediaNest...
echo Default URL: http://127.0.0.1:8099
echo The browser should open automatically. If not, open the URL above.
echo Keep this window open. Close it or press Ctrl+C to stop the server.
echo.
"%NODE%" --no-warnings "%~dp0server\src\main.js" --open %*
set "CODE=%errorlevel%"
echo.
echo Server stopped. Exit code: %CODE%
pause
