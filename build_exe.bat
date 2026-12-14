@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [1/2] 生成应用图标...
python make_icon.py
if errorlevel 1 exit /b 1
echo [2/2] 使用 PyInstaller 打包独立 EXE...
python -m PyInstaller --noconfirm --clean BluePulse.spec
if errorlevel 1 exit /b 1
echo.
echo 打包完成: "%~dp0dist\BluePulse蓝牙调试工具.exe"
