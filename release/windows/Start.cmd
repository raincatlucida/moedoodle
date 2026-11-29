@echo off
setlocal
pushd "%~dp0" || exit /b 1
".\runtime\node.exe" ".\launch.mjs"
set "exitCode=%ERRORLEVEL%"
popd
if not "%exitCode%"=="0" if not "%CI%"=="true" pause
exit /b %exitCode%
