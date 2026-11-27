@echo off
setlocal
cd /d "%~dp0"

rem Allow a phone on the same Wi-Fi to reach the app.
rem Change this to 127.0.0.1 if you only want local access.
set "HOST=0.0.0.0"

where node >nul 2>nul
if not errorlevel 1 goto use_path

set "BUNDLED_NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if exist "%BUNDLED_NODE%" goto use_bundled

echo.
echo Node.js 18 or newer is required.
echo Download it from https://nodejs.org/ and run this file again.
echo.
pause
exit /b 1

:use_path
echo.
echo Starting AEROLOG at http://127.0.0.1:4173
echo Press Ctrl+C to stop.
echo.
node server.mjs
pause
exit /b 0

:use_bundled
echo.
echo Starting AEROLOG at http://127.0.0.1:4173
echo Press Ctrl+C to stop.
echo.
"%BUNDLED_NODE%" server.mjs
pause
exit /b 0
