@echo off
setlocal DisableDelayedExpansion
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0scripts\workbench-windows.ps1" %*
set "result=%ERRORLEVEL%"
if not "%result%"=="0" if "%~1"=="" pause
if not "%result%"=="0" if not "%~1"=="" if exist "%~1\." pause
exit /b %result%
