@echo off
set "SYS=%SystemRoot%\System32"
"%SYS%\chcp.com" 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
set "ROOT=%~dp0"
set "QQ="

rem 自动探测 QQ.exe：环境变量 QQ_EXE_PATH > 运行中进程主模块路径 > 常见安装目录。
if defined QQ_EXE_PATH if exist "%QQ_EXE_PATH%" set "QQ=%QQ_EXE_PATH%"
if not defined QQ for /f "usebackq delims=" %%p in (`"%SYS%\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NoLogo -NonInteractive -Command "(Get-CimInstance Win32_Process -Filter \"Name='QQ.exe'\" | Select-Object -First 1 -ExpandProperty ExecutablePath)" 2^>nul`) do if not defined QQ set "QQ=%%p"
if not defined QQ if exist "%ProgramFiles%\Tencent\QQNT\QQ.exe" set "QQ=%ProgramFiles%\Tencent\QQNT\QQ.exe"
if not defined QQ if exist "%ProgramFiles(x86)%\Tencent\QQNT\QQ.exe" set "QQ=%ProgramFiles(x86)%\Tencent\QQNT\QQ.exe"
if not defined QQ if exist "%LOCALAPPDATA%\Tencent\QQNT\QQ.exe" set "QQ=%LOCALAPPDATA%\Tencent\QQNT\QQ.exe"

echo === QQOneBot 一键启动（内存注入）===
echo.

"%SYS%\tasklist.exe" /FI "IMAGENAME eq QQ.exe" 2>nul | "%SYS%\find.exe" /I "QQ.exe" >nul
if not errorlevel 1 (
    echo [!] 检测到已有 QQ 进程在运行。
    echo     默认保留现有进程直接注入，不会结束你的 QQ；仅在需要重启时才选择结束。
    set /p KILL=是否结束现有 QQ 后重启？输入 Y 结束重启，直接回车或 N 保留现有直接注入: 
    if /I "!KILL!"=="Y" goto :killrestart
    echo [1/3] 保留现有 QQ 进程，直接进入选号注入。
    goto :wait
)

echo [1/3] 未检测到 QQ，启动 QQ...
if not defined QQ echo [!] 未探测到 QQ.exe（可设置环境变量 QQ_EXE_PATH 指定），跳过启动，直接等待注入。
if defined QQ if exist "%QQ%" start "" "%QQ%"
goto :wait

:killrestart
echo [1/3] 结束现有 QQ 进程...
"%SYS%\taskkill.exe" /F /IM QQ.exe >nul 2>&1
"%SYS%\timeout.exe" /t 3 /nobreak >nul
echo [2/3] 启动 QQ...
if defined QQ if exist "%QQ%" start "" "%QQ%"

:wait
echo [2/3] 等待 QQ 主进程启动（15 秒）...
"%SYS%\timeout.exe" /t 15 /nobreak >nul

echo [3/3] 打开注入器，选择要注入的 QQ 号...
echo     输入序号或 QQ 号回车即注入；r 刷新，q 退出。
echo.
"%ROOT%out\Injector.exe"

echo.
echo === 注入流程结束 ===
echo 桥服务：http://127.0.0.1:8899
echo 探针日志：%APPDATA%\QQOneBot\
echo 桥日志：C:\tmp\qqonebot\
echo.
pause