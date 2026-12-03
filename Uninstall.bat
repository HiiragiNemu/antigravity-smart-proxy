@echo off
chcp 65001 >nul
echo ======================================================
echo   Antigravity Smart Proxy - Uninstall ^& Restore
echo ======================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Uninstall-Wrapper.ps1"
echo.
pause
