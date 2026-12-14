# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_all

bleak_datas, bleak_binaries, bleak_hidden = collect_all("bleak")
winrt_datas, winrt_binaries, winrt_hidden = collect_all("winrt")

datas = [
    ("static", "static"),
    *bleak_datas,
    *winrt_datas,
]
binaries = [
    *bleak_binaries,
    *winrt_binaries,
]
hiddenimports = [
    "serial",
    "serial.tools.list_ports",
    "serial.tools.list_ports_windows",
    "serial.win32",
    "aiohttp",
    "cryptography",
    "qrcode",
    "qrcode.image.svg",
    *bleak_hidden,
    *winrt_hidden,
]

a = Analysis(
    ["app.py"],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "numpy", "scipy", "pandas"],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="BluePulse蓝牙调试工具",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon="assets/bluepulse.ico",
)
