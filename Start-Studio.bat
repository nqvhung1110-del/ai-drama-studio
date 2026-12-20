@echo off
chcp 65001 >nul
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
cd /d "%APP_DIR%"
set "TEMP=%APP_DIR%\.cache"
set "TMP=%APP_DIR%\.cache"
REM Tu dong dong tien trinh cu dang chiem cong 3456 de 1-click restart khong bi loi EADDRINUSE
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3456 " ^| findstr "LISTENING"') do taskkill /F /PID %%a >nul 2>&1
echo.
echo ============================================
echo   AI Drama Studio - Dang khoi dong...
echo   Dia chi: http://localhost:3456
echo   Thu muc du lieu: %APP_DIR%
echo ============================================
echo.
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3456"
node server.js
pause
