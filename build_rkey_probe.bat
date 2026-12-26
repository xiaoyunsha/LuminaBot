@echo off
setlocal EnableExtensions

set "VCVARS=C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
if exist "%VCVARS%" goto :have_vc
echo [X] vcvars64.bat not found
exit /b 1
:have_vc

call "%VCVARS%" >nul
if errorlevel 1 echo [X] vcvars64 init failed & exit /b 1

set "OUT=%~dp0out"
if not exist "%OUT%" mkdir "%OUT%"

echo [*] compiling rkeyprobe.dll (MSVC x64 /MT)
cl /nologo /LD /O2 /MT /utf-8 /W3 /D_CRT_SECURE_NO_WARNINGS /Fe:"%OUT%\rkeyprobe.dll" /Fo:"%OUT%\rkeyprobe.obj" "%~dp0hookdll\rkey_probe.c" psapi.lib
if errorlevel 1 echo [X] Build FAILED. & exit /b 1

echo.
echo Build OK -^> %OUT%\rkeyprobe.dll
dir /b "%OUT%\rkeyprobe.dll"
exit /b 0
