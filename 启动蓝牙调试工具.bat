@echo off
chcp 65001 >nul
cd /d "%~dp0"
title BluePulse 蓝牙调试工作台
echo 正在启动 BluePulse 蓝牙调试工作台 (BLE + 经典蓝牙 SPP/RFCOMM)...
python app.py
if errorlevel 1 (
    echo.
    echo [错误] 启动失败，请确认 Python 与依赖已安装：pip install -r requirements.txt
    pause
)
