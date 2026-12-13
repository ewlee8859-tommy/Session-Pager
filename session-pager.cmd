@echo off
setlocal
set "NoDefaultCurrentDirectoryInExePath=1"
node "%~dp0bridge\cli.mjs" %*
