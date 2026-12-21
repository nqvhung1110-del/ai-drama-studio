@echo off
chcp 65001 >nul
title SD WebUI Forge - AI Drama Studio (Port 7862)

REM Kiem tra neu Forge da chay san o cong 7862 thi khong mo trung lap (tranh tran 4GB VRAM)
netstat -ano | findstr ":7862 " | findstr "LISTENING" >nul 2>&1
if %ERRORLEVEL% == 0 (
  echo ============================================================
  echo  [OK] SD WebUI Forge DA CHAY SAN tai http://127.0.0.1:7862
  echo  Khong can mo them cua so thu 2.
  echo ============================================================
  pause
  exit /b 0
)

cd /d "%~dp0"
call "%~dp0environment.bat"
cd /d "%~dp0webui"

REM Giam phan manh VRAM cho RTX 3050 4GB khi chay cung luc voi AI Drama Studio
set PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True
set COMMANDLINE_ARGS=--api --cors-allow-origins=* --cuda-malloc --port 7862

echo ============================================================
echo  Dang khoi dong SD WebUI Forge cho AI Drama Studio...
echo  API URL : http://127.0.0.1:7862 (tach biet cong 7860 & 3456)
echo  Luu y   : Giu cua so nay mo khi tao phim bang Forge Local
echo ============================================================
call webui.bat
