"""Classic Bluetooth SPP (Serial COM via pyserial + Direct RFCOMM socket + Win32 Discovery)."""

from __future__ import annotations

import asyncio
import ctypes
from ctypes import wintypes
import re
import socket
import threading
import time
from typing import Any, Awaitable, Callable

import serial
import serial.tools.list_ports

EventEmitter = Callable[[str, dict[str, Any]], Awaitable[None]]

_BT_ADDR_RE = re.compile(r"&([0-9A-Fa-f]{12})(?:_|\\|$)")

MAJOR_CLASSES: dict[int, str] = {
    0x00: "未分类",
    0x01: "计算机",
    0x02: "手机",
    0x03: "网络接入点",
    0x04: "音视频设备",
    0x05: "外设 (HID)",
    0x06: "成像设备",
    0x07: "穿戴设备",
    0x08: "玩具",
    0x09: "健康医疗",
}


def _bytes_to_hex(data: bytes) -> str:
    return " ".join(f"{b:02X}" for b in data)


def _safe_utf8(data: bytes) -> str:
    return data.decode("utf-8", errors="replace")


def _format_mac(raw12: str) -> str:
    upper = raw12.upper()
    return ":".join(upper[i : i + 2] for i in range(0, 12, 2))


def _decode_cod(cod: int) -> str:
    major = (cod >> 8) & 0x1F
    return MAJOR_CLASSES.get(major, f"Class 0x{cod:06X}")


class _SYSTEMTIME(ctypes.Structure):
    _fields_ = [
        ("wYear", wintypes.WORD),
        ("wMonth", wintypes.WORD),
        ("wDayOfWeek", wintypes.WORD),
        ("wDay", wintypes.WORD),
        ("wHour", wintypes.WORD),
        ("wMinute", wintypes.WORD),
        ("wSecond", wintypes.WORD),
        ("wMilliseconds", wintypes.WORD),
    ]


class _BLUETOOTH_DEVICE_SEARCH_PARAMS(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("fReturnAuthenticated", wintypes.BOOL),
        ("fReturnRemembered", wintypes.BOOL),
        ("fReturnUnknown", wintypes.BOOL),
        ("fReturnConnected", wintypes.BOOL),
        ("fIssueInquiry", wintypes.BOOL),
        ("cTimeoutMultiplier", ctypes.c_ubyte),
        ("hRadio", wintypes.HANDLE),
    ]


class _BLUETOOTH_DEVICE_INFO(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("Address", ctypes.c_uint64),
        ("ulClassofDevice", wintypes.ULONG),
        ("fConnected", wintypes.BOOL),
        ("fRemembered", wintypes.BOOL),
        ("fAuthenticated", wintypes.BOOL),
        ("stLastSeen", _SYSTEMTIME),
        ("stLastUsed", _SYSTEMTIME),
        ("szName", wintypes.WCHAR * 248),
    ]


def _win32_find_classic_devices(inquiry: bool = False) -> list[dict[str, Any]]:
    """Enumerate paired/remembered or nearby Classic Bluetooth devices via BluetoothAPIs.dll."""
    try:
        bth = ctypes.WinDLL("BluetoothAPIs.dll")
    except OSError:
        return []

    bth.BluetoothFindFirstDevice.restype = wintypes.HANDLE
    bth.BluetoothFindFirstDevice.argtypes = [
        ctypes.POINTER(_BLUETOOTH_DEVICE_SEARCH_PARAMS),
        ctypes.POINTER(_BLUETOOTH_DEVICE_INFO),
    ]
    bth.BluetoothFindNextDevice.restype = wintypes.BOOL
    bth.BluetoothFindNextDevice.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(_BLUETOOTH_DEVICE_INFO),
    ]
    bth.BluetoothFindDeviceClose.restype = wintypes.BOOL
    bth.BluetoothFindDeviceClose.argtypes = [wintypes.HANDLE]

    params = _BLUETOOTH_DEVICE_SEARCH_PARAMS()
    params.dwSize = ctypes.sizeof(params)
    params.fReturnAuthenticated = True
    params.fReturnRemembered = True
    params.fReturnUnknown = bool(inquiry)
    params.fReturnConnected = True
    params.fIssueInquiry = bool(inquiry)
    params.cTimeoutMultiplier = 3 if inquiry else 1
    params.hRadio = None

    info = _BLUETOOTH_DEVICE_INFO()
    info.dwSize = ctypes.sizeof(info)

    handle = bth.BluetoothFindFirstDevice(ctypes.byref(params), ctypes.byref(info))
    if not handle:
        return []

    devices: list[dict[str, Any]] = []
    try:
        while True:
            addr_bytes = info.Address.to_bytes(8, "little")[:6]
            mac = ":".join(f"{b:02X}" for b in reversed(addr_bytes))
            devices.append({
                "name": info.szName or "(未命名经典蓝牙设备)",
                "address": mac,
                "device_class": _decode_cod(info.ulClassofDevice),
                "connected": bool(info.fConnected),
                "authenticated": bool(info.fAuthenticated),
                "remembered": bool(info.fRemembered),
            })
            if not bth.BluetoothFindNextDevice(handle, ctypes.byref(info)):
                break
    finally:
        bth.BluetoothFindDeviceClose(handle)

    devices.sort(key=lambda d: (not d["connected"], not d["authenticated"], d["name"]))
    return devices


def list_serial_ports() -> list[dict[str, Any]]:
    """List system COM ports, flagging and prioritizing Windows Bluetooth SPP ports."""
    ports_out: list[dict[str, Any]] = []
    for port in serial.tools.list_ports.comports():
        hwid = port.hwid or ""
        desc = port.description or ""
        upper_hwid = hwid.upper()
        is_bt = (
            "BTHENUM" in upper_hwid
            or "00001101-0000-1000-8000-00805F9B34FB" in upper_hwid
            or "蓝牙" in desc
            or "BLUETOOTH" in desc.upper()
        )
        bt_mac = None
        match = _BT_ADDR_RE.search(hwid)
        if match:
            raw_mac = match.group(1)
            if raw_mac != "000000000000":
                bt_mac = _format_mac(raw_mac)
        ports_out.append({
            "device": port.device,
            "description": desc,
            "hwid": hwid,
            "is_bluetooth": is_bt,
            "bluetooth_mac": bt_mac,
        })

    ports_out.sort(key=lambda p: (not p["is_bluetooth"], p["device"]))
    return ports_out


class SPPManager:
    """Manages Classic Bluetooth SPP serial ports, direct RFCOMM sockets, and simulator."""

    def __init__(self, emit: EventEmitter) -> None:
        self._emit = emit
        self._loop: asyncio.AbstractEventLoop | None = None
        self._mode: str | None = None  # "serial" | "rfcomm" | "sim"
        self._target: str | None = None
        self._serial: serial.Serial | None = None
        self._rfcomm_sock: socket.socket | None = None
        self._stop_event = threading.Event()
        self._reader_thread: threading.Thread | None = None
        self._rx_bytes = 0
        self._tx_bytes = 0
        self._classic_devices: list[dict[str, Any]] = []
        self._lock = asyncio.Lock()

    def attach_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    @property
    def is_connected(self) -> bool:
        if self._mode == "sim":
            return True
        if self._mode == "serial":
            return bool(self._serial is not None and self._serial.is_open)
        if self._mode == "rfcomm":
            return self._rfcomm_sock is not None
        return False

    def get_snapshot(self) -> dict[str, Any]:
        return {
            "connected": self.is_connected,
            "mode": self._mode,
            "target": self._target,
            "rx_bytes": self._rx_bytes,
            "tx_bytes": self._tx_bytes,
            "ports": list_serial_ports(),
            "classic_devices": self._classic_devices,
            "rfcomm_supported": hasattr(socket, "AF_BLUETOOTH"),
        }

    async def refresh_ports(self) -> list[dict[str, Any]]:
        ports = await asyncio.to_thread(list_serial_ports)
        await self._emit("spp_ports", {"ports": ports})
        return ports

    async def discover_classic(self, inquiry: bool = False) -> list[dict[str, Any]]:
        devices = await asyncio.to_thread(_win32_find_classic_devices, inquiry)
        self._classic_devices = devices
        await self._emit("spp_classic_devices", {"devices": devices, "inquiry": inquiry})
        return devices

    async def connect_serial(
        self,
        port: str,
        baudrate: int = 115200,
        bytesize: int = 8,
        parity: str = "N",
        stopbits: float = 1.0,
        dtr: bool = True,
        rts: bool = True,
    ) -> dict[str, Any]:
        async with self._lock:
            await self.disconnect(silent=True)
            self._loop = asyncio.get_running_loop()

            if port == "SIM_SPP":
                self._mode = "sim"
                self._target = "SIM_SPP (虚拟 SPP 串口)"
                self._rx_bytes = 0
                self._tx_bytes = 0
                state = self.get_snapshot()
                await self._emit("spp_connected", state)
                return state

            def _open_port() -> serial.Serial:
                ser = serial.Serial()
                ser.port = port
                ser.baudrate = baudrate
                ser.bytesize = bytesize
                ser.parity = parity
                ser.stopbits = stopbits
                ser.timeout = 0.08
                ser.write_timeout = 2.0
                ser.dtr = dtr
                ser.rts = rts
                ser.open()
                return ser

            try:
                ser = await asyncio.to_thread(_open_port)
            except Exception as exc:
                await self._emit("spp_error", {"message": f"打开串口 {port} 失败: {exc}"})
                raise

            self._serial = ser
            self._mode = "serial"
            self._target = f"{port} @ {baudrate}"
            self._rx_bytes = 0
            self._tx_bytes = 0
            self._stop_event.clear()
            self._reader_thread = threading.Thread(
                target=self._serial_reader_loop,
                name=f"spp-serial-{port}",
                daemon=True,
            )
            self._reader_thread.start()
            state = self.get_snapshot()
            await self._emit("spp_connected", state)
            return state

    async def connect_rfcomm(self, address: str, channel: int = 1) -> dict[str, Any]:
        if not hasattr(socket, "AF_BLUETOOTH"):
            raise RuntimeError("当前 Python 环境不支持 AF_BLUETOOTH RFCOMM 套接字")
        async with self._lock:
            await self.disconnect(silent=True)
            self._loop = asyncio.get_running_loop()

            def _open_rfcomm() -> socket.socket:
                sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
                sock.settimeout(8.0)
                sock.connect((address, int(channel)))
                sock.settimeout(0.15)
                return sock

            try:
                sock = await asyncio.to_thread(_open_rfcomm)
            except Exception as exc:
                await self._emit("spp_error", {"message": f"RFCOMM 连接 {address} (Ch {channel}) 失败: {exc}"})
                raise

            self._rfcomm_sock = sock
            self._mode = "rfcomm"
            self._target = f"{address} (RFCOMM Ch {channel})"
            self._rx_bytes = 0
            self._tx_bytes = 0
            self._stop_event.clear()
            self._reader_thread = threading.Thread(
                target=self._rfcomm_reader_loop,
                name="spp-rfcomm-reader",
                daemon=True,
            )
            self._reader_thread.start()
            state = self.get_snapshot()
            await self._emit("spp_connected", state)
            return state

    def _serial_reader_loop(self) -> None:
        ser = self._serial
        if ser is None:
            return
        try:
            while not self._stop_event.is_set() and ser.is_open:
                waiting = ser.in_waiting
                chunk = ser.read(waiting if waiting > 0 else 1)
                if chunk:
                    self._dispatch_rx(chunk, self._target or "Serial")
        except Exception as exc:
            if not self._stop_event.is_set():
                self._dispatch_disconnect(f"串口读取中断: {exc}")

    def _rfcomm_reader_loop(self) -> None:
        sock = self._rfcomm_sock
        if sock is None:
            return
        try:
            while not self._stop_event.is_set():
                try:
                    chunk = sock.recv(4096)
                except socket.timeout:
                    continue
                if not chunk:
                    if not self._stop_event.is_set():
                        self._dispatch_disconnect("远端关闭了 RFCOMM 连接")
                    break
                self._dispatch_rx(chunk, self._target or "RFCOMM")
        except Exception as exc:
            if not self._stop_event.is_set():
                self._dispatch_disconnect(f"RFCOMM 连接中断: {exc}")

    def _dispatch_rx(self, data: bytes, source: str) -> None:
        self._rx_bytes += len(data)
        if self._loop and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(
                lambda: asyncio.create_task(self._emit_rx_packet(data, source))
            )

    def _dispatch_disconnect(self, reason: str) -> None:
        if self._loop and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(
                lambda: asyncio.create_task(self._handle_unexpected_disconnect(reason))
            )

    async def _handle_unexpected_disconnect(self, reason: str) -> None:
        target = self._target
        await self.disconnect(silent=True)
        await self._emit("spp_disconnected", {"target": target, "reason": reason})

    async def _emit_rx_packet(self, data: bytes, source: str) -> None:
        pkt = {
            "direction": "RX",
            "source": source,
            "hex": _bytes_to_hex(data),
            "utf8": _safe_utf8(data),
            "length": len(data),
            "rx_bytes": self._rx_bytes,
            "tx_bytes": self._tx_bytes,
            "timestamp": time.time(),
        }
        await self._emit("spp_packet", pkt)

    async def set_control_lines(self, dtr: bool | None = None, rts: bool | None = None) -> dict[str, Any]:
        if self._mode == "serial" and self._serial and self._serial.is_open:
            if dtr is not None:
                self._serial.dtr = bool(dtr)
            if rts is not None:
                self._serial.rts = bool(rts)
            return {"dtr": self._serial.dtr, "rts": self._serial.rts}
        return {"dtr": bool(dtr), "rts": bool(rts)}

    async def write(self, data: bytes) -> dict[str, Any]:
        if not self.is_connected:
            raise RuntimeError("当前未打开蓝牙串口或 RFCOMM 连接")

        if self._mode == "serial" and self._serial:
            await asyncio.to_thread(self._serial.write, data)
        elif self._mode == "rfcomm" and self._rfcomm_sock:
            await asyncio.to_thread(self._rfcomm_sock.sendall, data)
        elif self._mode == "sim":
            asyncio.create_task(self._sim_reply(data))

        self._tx_bytes += len(data)
        pkt = {
            "direction": "TX",
            "source": self._target or "SPP",
            "hex": _bytes_to_hex(data),
            "utf8": _safe_utf8(data),
            "length": len(data),
            "rx_bytes": self._rx_bytes,
            "tx_bytes": self._tx_bytes,
            "timestamp": time.time(),
        }
        await self._emit("spp_packet", pkt)
        return pkt

    async def _sim_reply(self, data: bytes) -> None:
        await asyncio.sleep(0.025)
        if self._mode != "sim":
            return
        text = data.decode("utf-8", errors="ignore").strip().upper()
        if text == "AT":
            reply = b"OK\r\n"
        elif text == "AT+VER?":
            reply = b"+VER:HC-05/SPP-Sim v2.1\r\n"
        elif text == "PING":
            reply = b"PONG\r\n"
        else:
            reply = b"[SPP ECHO] " + data
        self._rx_bytes += len(reply)
        await self._emit_rx_packet(reply, self._target or "SIM_SPP")

    async def disconnect(self, silent: bool = False) -> dict[str, Any]:
        target = self._target
        self._stop_event.set()

        if self._serial is not None:
            ser = self._serial
            self._serial = None
            try:
                await asyncio.to_thread(ser.close)
            except Exception:
                pass

        if self._rfcomm_sock is not None:
            sock = self._rfcomm_sock
            self._rfcomm_sock = None
            try:
                await asyncio.to_thread(sock.close)
            except Exception:
                pass

        if self._reader_thread and self._reader_thread.is_alive():
            await asyncio.to_thread(self._reader_thread.join, 0.5)
        self._reader_thread = None

        self._mode = None
        self._target = None
        if not silent and target is not None:
            await self._emit("spp_disconnected", {"target": target, "reason": "主动关闭"})
        return {"connected": False}
