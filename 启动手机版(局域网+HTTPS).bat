@echo off
chcp 65001 >nul
cd /d "%~dp0"
title BluePulse 蓝牙调试工作台 (桌面 + 手机扫码版)
echo 正在启动 BluePulse（已开启局域网 HTTP + HTTPS 手机扫码模式）...
python app.py --lan
if errorlevel 1 (
    echo.
    echo [错误] 启动失败，请确认依赖已安装：pip install -r requirements.txt
    pause
)
