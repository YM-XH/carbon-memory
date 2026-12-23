@echo off
setlocal DisableDelayedExpansion
set "ymNode="

if defined YM_NODE call :checkNode "%YM_NODE:"=%"
if defined ymNode goto run

for /f "delims=" %%N in ('%SystemRoot%\System32\where.exe $PATH:node.exe 2^>nul') do call :checkNode "%%N"
if defined ymNode goto run

for /d %%D in ("%LOCALAPPDATA%\dsh-copilot\node-*") do (
  call :checkNode "%%~fD\node.exe"
)
if defined ymNode goto run

for /d %%D in ("%USERPROFILE%\.cache\codex-runtimes\*") do (
  call :checkNode "%%~fD\dependencies\node\bin\node.exe"
)
if defined ymNode goto run

for /d %%D in ("%LOCALAPPDATA%\OpenAI\Codex\runtimes\*") do (
  call :checkNode "%%~fD\bin\node.exe"
  for /d %%R in ("%%~fD\*") do call :checkNode "%%~fR\bin\node.exe"
)
if defined ymNode goto run

echo YM-memory Carbon: Node.js 22.15.0 or newer was not found in YM_NODE, PATH, or local runtimes. 1>&2
exit /b 1

:checkNode
if defined ymNode exit /b 0
if not exist "%~1" exit /b 1
"%~1" -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 15) ? 0 : 1)" >nul 2>&1
if errorlevel 1 exit /b 1
set "ymNode=%~1"
exit /b 0

:run
"%ymNode%" "%~dp0ym-memory.mjs" cli %*
exit /b %ERRORLEVEL%
