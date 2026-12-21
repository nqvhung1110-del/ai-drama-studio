@echo off
title LocalAI Studio v8 Launcher
cd /d "%~dp0"
echo [1/2] Starting Civitai & IP-Adapter Bridge on port 7861...
start "LocalAI Bridge 7861" /min "%~dp0system\python\python.exe" "%~dp0civitai_bridge.py"
echo [2/2] Starting SD WebUI Forge on port 7860...
call "%~dp0run.bat"
