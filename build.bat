@echo off
setlocal EnableExtensions
chcp 65001 >nul

rem gcc lookup order: MINGW_BIN env var, then gcc on PATH, then common install dirs
set "MINGW=%MINGW_BIN%"
if not defined MINGW for /f "delims=" %%i in ('where gcc 2^>nul') do if not defined MINGW set "MINGW=%%~dpi"
if not defined MINGW if exist "%ProgramFiles%\mingw64\bin\gcc.exe" set "MINGW=%ProgramFiles%\mingw64\bin"
if not defined MINGW if exist "C:\msys64\mingw64\bin\gcc.exe" set "MINGW=C:\msys64\mingw64\bin"
if not defined MINGW (
  echo [X] gcc not found. Install MinGW-w64 and add its bin to PATH, or set MINGW_BIN.
  exit /b 1
)

set "OUT=%~dp0out"
if not exist "%OUT%" mkdir "%OUT%"

echo [1/3] compiling hookprobe.dll (MinGW gcc)
"%MINGW%\gcc.exe" -shared -static -static-libgcc -O2 -o "%OUT%\hookprobe.dll" "%~dp0hookdll\probe.c" -lpsapi
if errorlevel 1 goto :err

echo [2/3] compiling isolateprobe.dll (V8 isolate probe)
"%MINGW%\gcc.exe" -shared -static -static-libgcc -O2 -o "%OUT%\isolateprobe.dll" "%~dp0hookdll\isolate_probe.c" -lpsapi
if errorlevel 1 goto :err

echo [3/3] compiling Injector.exe (.NET csc)
set "CSC=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo [X] csc.exe not found: %CSC%
  exit /b 1
)
"%CSC%" /nologo /platform:x64 /codepage:65001 /r:System.Management.dll /out:"%OUT%\Injector.exe" "%~dp0launcher\Injector.cs"
if errorlevel 1 goto :err

echo.
echo Build OK -^> %OUT%
dir /b "%OUT%"
exit /b 0

:err
echo Build FAILED.
exit /b 1
