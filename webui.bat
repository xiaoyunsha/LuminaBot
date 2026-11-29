@echo off
setlocal EnableExtensions
set "SYS=%SystemRoot%\System32"
set "ROOT=%~dp0"
set "PORT=8898"

if not exist "%ROOT%webui\server\server.js" goto no_script

rem Node lookup: bundled node.exe in this folder, then node on PATH
set "NODE_EXE="
if exist "%ROOT%node.exe" set "NODE_EXE=%ROOT%node.exe"
if not defined NODE_EXE where node >nul 2>&1 && set "NODE_EXE=node"
if not defined NODE_EXE goto no_node

set "RUNNING="
for /f "tokens=*" %%p in ('%SYS%\netstat -ano ^| %SYS%\findstr ":%PORT% " ^| %SYS%\findstr LISTENING') do set "RUNNING=1"

if not defined RUNNING (
  echo === LuminaBot Web UI ===
  echo [1/2] Starting backend on port %PORT% ...
  start "LuminaBot-Backend" /D "%ROOT%" /B "%NODE_EXE%" webui\server\server.js
  %SYS%\timeout /t 2 /nobreak >nul
) else (
  echo === LuminaBot Web UI ===
  echo [1/2] Backend already running, reusing it.
)

echo [2/2] Opening browser ...
start "" "http://127.0.0.1:%PORT%/"
echo.
echo Panel: http://127.0.0.1:%PORT%/
echo Tip: this panel only lists injected QQ instances. Launch/inject a QQ first, then pick one to inject.
echo Closing this window does not stop the backend; to stop it, end the matching node.exe task.
echo.
pause
exit /b 0

:no_script
echo [X] Script not found: %ROOT%webui\server\server.js
echo     Make sure this bat sits in the win-inject folder.
pause
exit /b 1

:no_node
echo [X] Node.js not found. Install Node 20+ and add it to PATH.
pause
exit /b 1