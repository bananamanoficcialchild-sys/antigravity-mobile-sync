@echo off
setlocal
cd /d "%~dp0sidecars\mobile_sync"
echo Starting Antigravity Mobile Sync Bridge on port 47920...
node server.mjs
