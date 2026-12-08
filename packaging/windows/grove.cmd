@echo off
rem Grove from a command prompt: "grove sync ..." and "grove mcp" run in this
rem console (see launcher/sync-cli.ts, launcher/mcp.ts); anything else (a link, --new-window) goes to
rem Grove.exe, which starts Grove or hands it to the one running.
set "grove_stdio="
if /i "%~1"=="sync" set "grove_stdio=1"
if /i "%~1"=="mcp" set "grove_stdio=1"
if defined grove_stdio (
  if exist "%LOCALAPPDATA%\Grove\app\launcher\grove.ts" (
    "%~dp0node\node.exe" "%LOCALAPPDATA%\Grove\app\launcher\grove.ts" %*
  ) else (
    "%~dp0node\node.exe" "%~dp0app\launcher\grove.ts" %*
  )
) else (
  start "" "%~dp0Grove.exe" %*
)
