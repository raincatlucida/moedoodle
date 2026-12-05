@echo off
setlocal
pushd "%~dp0" || exit /b 1
".\runtime\node.exe" --env-file-if-exists=.env ".\update.mjs" %*
set "exitCode=%ERRORLEVEL%"
popd
if not "%CI%"=="true" pause
exit /b %exitCode%
