@echo off
setlocal EnableExtensions
chcp 65001 >nul

set "SYS=%SystemRoot%\System32"
set "ROOT=%~dp0"
if not defined WEBUI_PORT set "WEBUI_PORT=8898"
if not defined LUMINA_CONSOLE_MODE set "LUMINA_CONSOLE_MODE=simple"

if not exist "%ROOT%webui\server\server.js" goto no_script

rem Prefer the bundled Node runtime, then fall back to PATH.
set "NODE_EXE="
if exist "%ROOT%node.exe" set "NODE_EXE=%ROOT%node.exe"
if not defined NODE_EXE where node >nul 2>&1 && set "NODE_EXE=node"
if not defined NODE_EXE goto no_node

set "RUNNING="
for /f "tokens=*" %%p in ('%SYS%\netstat -ano ^| %SYS%\findstr ":%WEBUI_PORT% " ^| %SYS%\findstr LISTENING') do set "RUNNING=1"

if not defined RUNNING (
  echo === NebulaCore WebUI ===
  echo Starting on http://127.0.0.1:%WEBUI_PORT%/
  start "" "http://127.0.0.1:%WEBUI_PORT%/"
  "%NODE_EXE%" "%ROOT%webui\server\server.js"
  exit /b %ERRORLEVEL%
)

echo === NebulaCore WebUI ===
echo Backend is already running on port %WEBUI_PORT%.
echo Opening the control panel; console logs stay in the original backend window.
start "" "http://127.0.0.1:%WEBUI_PORT%/"
exit /b 0

:no_script
echo [ERROR] Missing webui\server\server.js next to this script.
exit /b 1

:no_node
echo [ERROR] Node.js was not found. Install Node.js 20+ or put node.exe next to webui.bat.
exit /b 1
