@echo off
setlocal
if "%~1"=="" (
  echo Drop a SQLite backup onto Restore.cmd, or run:
  echo Restore.cmd backup.sqlite [new-database.sqlite]
  pause
  exit /b 1
)
if not exist "%~dp0data" mkdir "%~dp0data"
set "TARGET=%~2"
if not defined TARGET set "TARGET=%~dp0data\restored.sqlite"
"%~dp0runtime\node.exe" "%~dp0restore-backup.mjs" --source "%~1" --output "%TARGET%"
if errorlevel 1 (
  pause
  exit /b 1
)
echo Restored: "%TARGET%"
echo To start with this file, set MOEWDOODLE_DB_PATH to the restored path, then run Start.cmd.
pause
