@echo off
title Unified Portal (All In One ERP)
cd /d "%~dp0"
echo Starting Unified Portal at http://127.0.0.1:3480 ...
start "" cmd /c "timeout /t 1 >nul && start http://127.0.0.1:3480"
node server.js
pause
