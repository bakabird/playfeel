@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
call .\run.cmd --desktop
if not errorlevel 1 exit /b 0
pause
exit /b 1
