@echo off
chcp 65001 >nul
echo ======================================================
echo   Antigravity Smart Proxy - One-Click Installer
echo ======================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Wrapper.ps1"
if errorlevel 1 (
  echo.
  echo [ERROR] Installation failed. Please check the message above.
) else (
  echo.
  echo [DONE] Please restart Antigravity once to activate smart proxy routing!
)
echo.
pause
