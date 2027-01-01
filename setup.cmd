@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
node -e "process.exit(parseInt(process.versions.node, 10) >= 24 ? 0 : 1)" >nul 2>&1 || goto missing
where npm.cmd >nul 2>&1 || goto missing
npm.cmd run --silent wizard -- %*
exit /b %errorlevel%
:missing
echo Playfeel requires Node.js 24 or newer and npm. Install from https://nodejs.org/en/download and try again. 1>&2
exit /b 1
