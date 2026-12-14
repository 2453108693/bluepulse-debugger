"""Real Windows BLE GATT Manager (via bleak) + optional virtual BLE test device."""

from __future__ import annotations

import asyncio
import time
from typing import Any, Awaitable, Callable

from bleak import BleakClient, BleakScanner
from bleak.backends.device import BLEDevice
from bleak.backends.scanner import AdvertisementData

from sig_uuids import format_uuid_label, lookup_company

SIM_BLE_ADDRESS = "SIM:EC:59:32:00:01"
SIM_BLE_NAME = "BluePulse-Sim-ESP32"

EventEmitter = Callable[[str, dict[str, Any]], Awaitable[None]]


def _bytes_to_hex(data: bytes | bytearray) -> str:
    return " ".join(f"{b:02X}" for b in data)


def _safe_utf8(data: bytes | bytearray) -> str:
    return bytes(data).decode("utf-8", errors="replace")


def _modbus_crc16(data: bytes) -> bytes:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc.to_bytes(2, "little")


class _SimDescriptor:
    def __init__(self, handle: int, uuid: str, value: bytes = b"\x00\x00") -> None:
        self.handle = handle
        self.uuid = uuid
        self.description = format_uuid_label(uuid)
        self.value = value


class _SimCharacteristic:
    def __init__(
        self,
        handle: int,
        uuid: str,
        service_uuid: str,
        properties: list[str],
        value: bytes = b"",
        descriptors: list[_SimDescriptor] | None = None,
    ) -> None:
        self.handle = handle
        self.uuid = uuid
        self.service_uuid = service_uuid
        self.properties = properties
        self.description = format_uuid_label(uuid)
        self.max_write_without_response_size = 244
        self.value = value
        self.descriptors = descriptors or []


class _SimService:
    def __init__(self, handle: int, uuid: str, characteristics: list[_SimCharacteristic]) -> None:
        self.handle = handle
        self.uuid = uuid
        self.description = format_uuid_label(uuid)
        self.characteristics = characteristics


class SimBLEDeviceSession:
    """Self-contained simulated BLE GATT peripheral for UI verification and offline demos."""

    def __init__(self, on_notify: Callable[[int, str, bytes], None]) -> None:
        self.address = SIM_BLE_ADDRESS
        self.name = SIM_BLE_NAME
        self.mtu_size = 247
        self.is_connected = True
        self._on_notify = on_notify
        self._notified: set[int] = set()
        self._battery = 92
        self._battery_task: asyncio.Task[None] | None = None

        self.services = [
            _SimService(
                1,
                "00001800-0000-1000-8000-00805f9b34fb",
                [
                    _SimCharacteristic(
                        2,
                        "00002a00-0000-1000-8000-00805f9b34fb",
                        "00001800-0000-1000-8000-00805f9b34fb",
                        ["read"],
                        SIM_BLE_NAME.encode("utf-8"),
                    ),
                ],
            ),
            _SimService(
                10,
                "0000180f-0000-1000-8000-00805f9b34fb",
                [
                    _SimCharacteristic(
                        11,
                        "00002a19-0000-1000-8000-00805f9b34fb",
                        "0000180f-0000-1000-8000-00805f9b34fb",
                        ["read", "notify"],
                        bytes([self._battery]),
                        [_SimDescriptor(12, "00002902-0000-1000-8000-00805f9b34fb", b"\x00\x00")],
                    ),
                ],
            ),
            _SimService(
                20,
                "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
                [
                    _SimCharacteristic(
                        21,
                        "6e400002-b5a3-f393-e0a9-e50e24dcca9e",
                        "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
                        ["write", "write-without-response"],
                        b"",
                    ),
                    _SimCharacteristic(
                        22,
                        "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
                        "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
                        ["notify", "read"],
                        b"READY\r\n",
                        [
                            _SimDescriptor(23, "00002902-0000-1000-8000-00805f9b34fb", b"\x00\x00"),
                            _SimDescriptor(24, "00002901-0000-1000-8000-00805f9b34fb", b"Nordic UART TX Stream"),
                        ],
                    ),
                ],
            ),
        ]
        self._chars: dict[int, _SimCharacteristic] = {
            c.handle: c for s in self.services for c in s.characteristics
        }
        self._descs: dict[int, _SimDescriptor] = {
            d.handle: d for c in self._chars.values() for d in c.descriptors
        }

    async def disconnect(self) -> None:
        self.is_connected = False
        if self._battery_task:
            self._battery_task.cancel()
            self._battery_task = None

    async def read_gatt_char(self, handle: int) -> bytes:
        char = self._chars[handle]
        return char.value

    async def write_gatt_char(self, handle: int, data: bytes, response: bool = True) -> None:
        _ = response
        char = self._chars[handle]
        char.value = data
        if handle == 21 and 22 in self._notified:
            reply = self._build_nus_reply(data)
            self._chars[22].value = reply
            asyncio.create_task(self._delayed_notify(22, self._chars[22].uuid, reply))

    async def _delayed_notify(self, handle: int, uuid_str: str, reply: bytes) -> None:
        await asyncio.sleep(0.03)
        if self.is_connected and handle in self._notified:
            self._on_notify(handle, uuid_str, reply)

    def _build_nus_reply(self, data: bytes) -> bytes:
        text = data.decode("utf-8", errors="ignore").strip()
        upper = text.upper()
        if upper == "AT":
            return b"OK\r\n"
        if upper == "AT+VER?":
            return b"+VER:BluePulse-Sim v1.0 (ESP32-S3)\r\n"
        if upper == "AT+PING":
            return b"+PONG\r\n"
        if len(data) >= 6 and data[0] == 0x01 and data[1] == 0x03:
            # Return synthetic Modbus register values (25.4 C, 61.2 %RH)
            body = bytes([0x01, 0x03, 0x04, 0x00, 0xFE, 0x02, 0x64])
            return body + _modbus_crc16(body)
        return b"[SIM ECHO] " + data

    async def start_notify(self, handle: int) -> None:
        self._notified.add(handle)
        if handle == 11 and self._battery_task is None:
            self._battery_task = asyncio.create_task(self._battery_loop())

    async def stop_notify(self, handle: int) -> None:
        self._notified.discard(handle)
        if handle == 11 and self._battery_task is not None:
            self._battery_task.cancel()
            self._battery_task = None

    async def _battery_loop(self) -> None:
        try:
            while self.is_connected and 11 in self._notified:
                await asyncio.sleep(3.0)
                if not self.is_connected or 11 not in self._notified:
                    break
                self._battery = 100 if self._battery <= 15 else self._battery - 1
                val = bytes([self._battery])
                self._chars[11].value = val
                self._on_notify(11, self._chars[11].uuid, val)
        except asyncio.CancelledError:
            pass

    async def read_gatt_descriptor(self, handle: int) -> bytes:
        return self._descs[handle].value

    async def write_gatt_descriptor(self, handle: int, data: bytes) -> None:
        self._descs[handle].value = data


class BLEManager:
    """Manages real Windows BLE scanning, connections, GATT operations, and optional simulator."""

    def __init__(self, emit: EventEmitter) -> None:
        self._emit = emit
        self._loop: asyncio.AbstractEventLoop | None = None
        self._scanner: BleakScanner | None = None
        self._scanning = False
        self._scan_stop_task: asyncio.Task[None] | None = None
        self._flush_task: asyncio.Task[None] | None = None
        self._dirty_devices: set[str] = set()

        self._devices: dict[str, dict[str, Any]] = {}
        self._ble_devices: dict[str, BLEDevice] = {}

        self._client: BleakClient | None = None
        self._sim_client: SimBLEDeviceSession | None = None
        self._connected_address: str | None = None
        self._connected_name: str | None = None
        self._is_sim: bool = False
        self._char_by_handle: dict[int, Any] = {}
        self._desc_by_handle: dict[int, Any] = {}
        self._active_notifies: set[int] = set()
        self._connect_lock = asyncio.Lock()

    def attach_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def get_snapshot(self) -> dict[str, Any]:
        """Return full current BLE manager state for newly connected UI clients."""
        return {
            "scanning": self._scanning,
            "devices": sorted(
                self._devices.values(),
                key=lambda d: (d.get("rssi") if d.get("rssi") is not None else -999),
                reverse=True,
            ),
            "connected": self.is_connected,
            "is_sim": self._is_sim,
            "address": self._connected_address,
            "name": self._connected_name,
            "mtu": self._get_mtu(),
            "services": self._serialize_services(),
            "active_notifies": sorted(self._active_notifies),
        }

    @property
    def is_connected(self) -> bool:
        if self._sim_client is not None:
            return self._sim_client.is_connected
        return bool(self._client is not None and self._client.is_connected)

    def _get_mtu(self) -> int | None:
        if self._sim_client is not None:
            return self._sim_client.mtu_size
        if self._client is not None and self._client.is_connected:
            return getattr(self._client, "mtu_size", None)
        return None

    async def start_scan(self, duration: float = 0.0, active: bool = True) -> dict[str, Any]:
        """Start BLE advertisement scanning (duration=0 means continuous until stopped)."""
        if self._scanning:
            return {"scanning": True}
        self._loop = asyncio.get_running_loop()

        def _on_detect(device: BLEDevice, adv: AdvertisementData) -> None:
            self._handle_advertisement(device, adv)

        scanning_mode = "active" if active else "passive"
        self._scanner = BleakScanner(detection_callback=_on_detect, scanning_mode=scanning_mode)
        try:
            await self._scanner.start()
        except Exception as exc:
            self._scanner = None
            await self._emit("ble_error", {"message": f"启动 BLE 扫描失败: {exc}"})
            raise

        self._scanning = True
        if self._flush_task is None or self._flush_task.done():
            self._flush_task = asyncio.create_task(self._flush_device_updates())

        if duration and duration > 0:
            self._scan_stop_task = asyncio.create_task(self._auto_stop_scan(duration))

        await self._emit("ble_scan_state", {"scanning": True, "duration": duration})
        return {"scanning": True}

    async def _auto_stop_scan(self, duration: float) -> None:
        try:
            await asyncio.sleep(duration)
            await self.stop_scan()
        except asyncio.CancelledError:
            pass

    async def stop_scan(self) -> dict[str, Any]:
        """Stop active BLE advertisement scanning."""
        if self._scan_stop_task:
            self._scan_stop_task.cancel()
            self._scan_stop_task = None
        if self._scanner is not None:
            try:
                await self._scanner.stop()
            except Exception:
                pass
            self._scanner = None
        self._scanning = False
        if self._flush_task:
            self._flush_task.cancel()
            self._flush_task = None
        await self._flush_dirty_now()
        await self._emit("ble_scan_state", {"scanning": False})
        return {"scanning": False}

    def clear_devices(self) -> None:
        """Clear discovered BLE device cache (preserving connected device metadata if needed)."""
        self._devices.clear()
        self._ble_devices.clear()
        self._dirty_devices.clear()

    def _handle_advertisement(self, device: BLEDevice, adv: AdvertisementData) -> None:
        addr = device.address
        self._ble_devices[addr] = device
        now = time.time()
        existing = self._devices.get(addr)
        rssi = adv.rssi
        history = list(existing["rssi_history"]) if existing else []
        if rssi is not None:
            history.append(rssi)
            if len(history) > 20:
                history = history[-20:]

        mfg_list = []
        for cid, payload in (adv.manufacturer_data or {}).items():
            mfg_list.append({
                "company_id": f"0x{cid:04X}",
                "company_name": lookup_company(cid),
                "hex": _bytes_to_hex(payload),
            })

        svc_uuids = []
        for u in (adv.service_uuids or []):
            svc_uuids.append({"uuid": u, "label": format_uuid_label(u)})

        svc_data = []
        for u, payload in (adv.service_data or {}).items():
            svc_data.append({
                "uuid": u,
                "label": format_uuid_label(u),
                "hex": _bytes_to_hex(payload),
            })

        name = adv.local_name or device.name or (existing.get("name") if existing else "") or ""
        connectable: bool | None = existing.get("connectable") if existing else None
        pdata = adv.platform_data
        if isinstance(pdata, tuple) and pdata:
            raw_args = pdata[0]
            if hasattr(raw_args, "is_connectable"):
                connectable = bool(raw_args.is_connectable)
        elif hasattr(pdata, "is_connectable"):
            connectable = bool(pdata.is_connectable)

        self._devices[addr] = {
            "address": addr,
            "name": name,
            "rssi": rssi,
            "rssi_history": history,
            "tx_power": adv.tx_power,
            "connectable": connectable,
            "manufacturer_data": mfg_list,
            "service_uuids": svc_uuids,
            "service_data": svc_data,
            "adv_count": (existing["adv_count"] + 1) if existing else 1,
            "last_seen": now,
        }
        self._dirty_devices.add(addr)

    async def _flush_dirty_now(self) -> None:
        if not self._dirty_devices:
            return
        addrs = list(self._dirty_devices)
        self._dirty_devices.clear()
        batch = [self._devices[a] for a in addrs if a in self._devices]
        if batch:
            await self._emit("ble_devices_batch", {"devices": batch})

    async def _flush_device_updates(self) -> None:
        try:
            while self._scanning:
                await asyncio.sleep(0.18)
                await self._flush_dirty_now()
        except asyncio.CancelledError:
            pass

    async def connect(
        self,
        address: str,
        timeout: float = 15.0,
        pair: bool = False,
        simulate: bool = False,
    ) -> dict[str, Any]:
        """Connect to a real BLE device or the virtual test device."""
        async with self._connect_lock:
            await self.disconnect(silent=True)
            self._loop = asyncio.get_running_loop()

            if simulate or address == SIM_BLE_ADDRESS:
                self._is_sim = True
                self._connected_address = SIM_BLE_ADDRESS
                self._connected_name = SIM_BLE_NAME
                self._sim_client = SimBLEDeviceSession(self._handle_sim_notify)
                self._index_services(self._sim_client.services)
                payload = self._connected_payload()
                await self._emit("ble_connected", payload)
                return payload

            target: BLEDevice | str = self._ble_devices.get(address, address)
            known_name = (self._devices.get(address) or {}).get("name") or address
            await self._emit("ble_connecting", {"address": address, "name": known_name})

            def _on_disconnect(client: BleakClient) -> None:
                if self._loop and not self._loop.is_closed():
                    self._loop.call_soon_threadsafe(
                        lambda: asyncio.create_task(self._on_client_disconnected(client))
                    )

            client = BleakClient(
                target,
                disconnected_callback=_on_disconnect,
                timeout=timeout,
                pair=pair,
            )
            try:
                await client.connect()
            except Exception as exc:
                await self._emit("ble_error", {"message": f"连接 {address} 失败: {exc}"})
                raise

            self._client = client
            self._is_sim = False
            self._connected_address = client.address
            self._connected_name = client.name or known_name
            self._index_services(client.services)
            payload = self._connected_payload()
            await self._emit("ble_connected", payload)
            return payload

    async def _on_client_disconnected(self, client: BleakClient) -> None:
        if client is not self._client:
            return
        addr = self._connected_address
        self._reset_connection_state()
        await self._emit("ble_disconnected", {"address": addr, "reason": "远端或系统断开连接"})

    async def disconnect(self, silent: bool = False) -> dict[str, Any]:
        """Disconnect active BLE session cleanly."""
        addr = self._connected_address
        sim = self._sim_client
        client = self._client
        self._reset_connection_state()

        if sim is not None:
            await sim.disconnect()
        if client is not None:
            try:
                await client.disconnect()
            except Exception:
                pass

        if not silent and addr is not None:
            await self._emit("ble_disconnected", {"address": addr, "reason": "主动断开"})
        return {"connected": False}

    def _reset_connection_state(self) -> None:
        self._client = None
        self._sim_client = None
        self._connected_address = None
        self._connected_name = None
        self._is_sim = False
        self._char_by_handle.clear()
        self._desc_by_handle.clear()
        self._active_notifies.clear()

    def _index_services(self, services: Any) -> None:
        self._char_by_handle.clear()
        self._desc_by_handle.clear()
        for svc in services:
            for char in svc.characteristics:
                self._char_by_handle[char.handle] = char
                for desc in char.descriptors:
                    self._desc_by_handle[desc.handle] = desc

    def _serialize_services(self) -> list[dict[str, Any]]:
        services_src = None
        if self._sim_client is not None:
            services_src = self._sim_client.services
        elif self._client is not None and self._client.is_connected:
            services_src = self._client.services
        if not services_src:
            return []

        result = []
        for svc in services_src:
            chars_out = []
            for char in svc.characteristics:
                descs_out = [
                    {
                        "handle": d.handle,
                        "uuid": d.uuid,
                        "label": format_uuid_label(d.uuid, getattr(d, "description", "")),
                    }
                    for d in char.descriptors
                ]
                chars_out.append({
                    "handle": char.handle,
                    "uuid": char.uuid,
                    "label": format_uuid_label(char.uuid, getattr(char, "description", "")),
                    "properties": list(char.properties),
                    "max_write_without_response_size": getattr(char, "max_write_without_response_size", None),
                    "notifying": char.handle in self._active_notifies,
                    "descriptors": descs_out,
                })
            result.append({
                "handle": svc.handle,
                "uuid": svc.uuid,
                "label": format_uuid_label(svc.uuid, getattr(svc, "description", "")),
                "characteristics": chars_out,
            })
        return result

    def _connected_payload(self) -> dict[str, Any]:
        return {
            "connected": self.is_connected,
            "is_sim": self._is_sim,
            "address": self._connected_address,
            "name": self._connected_name,
            "mtu": self._get_mtu(),
            "services": self._serialize_services(),
            "active_notifies": sorted(self._active_notifies),
        }

    def _require_char(self, handle: int) -> Any:
        if not self.is_connected:
            raise RuntimeError("当前未连接 BLE 设备")
        char = self._char_by_handle.get(handle)
        if char is None:
            raise KeyError(f"未找到特征值 Handle {handle}")
        return char

    async def read_char(self, handle: int) -> dict[str, Any]:
        char = self._require_char(handle)
        if self._sim_client is not None:
            raw = bytes(await self._sim_client.read_gatt_char(handle))
        else:
            raw = bytes(await self._client.read_gatt_char(char))
        pkt = {
            "direction": "RX",
            "source": f"{format_uuid_label(char.uuid)} (0x{handle:04X})",
            "handle": handle,
            "uuid": char.uuid,
            "hex": _bytes_to_hex(raw),
            "utf8": _safe_utf8(raw),
            "length": len(raw),
            "timestamp": time.time(),
        }
        await self._emit("ble_packet", pkt)
        return pkt

    async def write_char(self, handle: int, data: bytes, response_mode: str = "auto") -> dict[str, Any]:
        char = self._require_char(handle)
        props = set(char.properties)
        if response_mode == "with":
            use_resp = True
        elif response_mode == "without":
            use_resp = False
        else:
            use_resp = "write" in props or "write-without-response" not in props

        if self._sim_client is not None:
            await self._sim_client.write_gatt_char(handle, data, response=use_resp)
        else:
            await self._client.write_gatt_char(char, data, response=use_resp)

        pkt = {
            "direction": "TX",
            "source": f"{format_uuid_label(char.uuid)} (0x{handle:04X}) [{'W-Resp' if use_resp else 'W-NoResp'}]",
            "handle": handle,
            "uuid": char.uuid,
            "hex": _bytes_to_hex(data),
            "utf8": _safe_utf8(data),
            "length": len(data),
            "timestamp": time.time(),
        }
        await self._emit("ble_packet", pkt)
        return pkt

    async def toggle_notify(self, handle: int, enable: bool) -> dict[str, Any]:
        char = self._require_char(handle)
        if enable:
            if handle not in self._active_notifies:
                if self._sim_client is not None:
                    await self._sim_client.start_notify(handle)
                else:
                    def _cb(sender: Any, data: bytearray) -> None:
                        raw = bytes(data)
                        sender_handle = getattr(sender, "handle", handle)
                        sender_uuid = getattr(sender, "uuid", char.uuid)
                        if self._loop and not self._loop.is_closed():
                            self._loop.call_soon_threadsafe(
                                lambda: asyncio.create_task(self._emit_notify_packet(sender_handle, sender_uuid, raw))
                            )

                    await self._client.start_notify(char, _cb)
                self._active_notifies.add(handle)
        else:
            if handle in self._active_notifies:
                if self._sim_client is not None:
                    await self._sim_client.stop_notify(handle)
                else:
                    await self._client.stop_notify(char)
                self._active_notifies.discard(handle)

        state = {
            "handle": handle,
            "uuid": char.uuid,
            "enabled": handle in self._active_notifies,
            "active_notifies": sorted(self._active_notifies),
        }
        await self._emit("ble_notify_state", state)
        return state

    def _handle_sim_notify(self, handle: int, uuid_str: str, data: bytes) -> None:
        if self._loop and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(
                lambda: asyncio.create_task(self._emit_notify_packet(handle, uuid_str, data))
            )

    async def _emit_notify_packet(self, handle: int, uuid_str: str, data: bytes) -> None:
        pkt = {
            "direction": "NOTIFY",
            "source": f"{format_uuid_label(uuid_str)} (0x{handle:04X})",
            "handle": handle,
            "uuid": uuid_str,
            "hex": _bytes_to_hex(data),
            "utf8": _safe_utf8(data),
            "length": len(data),
            "timestamp": time.time(),
        }
        await self._emit("ble_packet", pkt)

    async def read_descriptor(self, handle: int) -> dict[str, Any]:
        if not self.is_connected:
            raise RuntimeError("当前未连接 BLE 设备")
        desc = self._desc_by_handle.get(handle)
        if desc is None:
            raise KeyError(f"未找到描述符 Handle {handle}")
        if self._sim_client is not None:
            raw = bytes(await self._sim_client.read_gatt_descriptor(handle))
        else:
            raw = bytes(await self._client.read_gatt_descriptor(desc))
        pkt = {
            "direction": "RX",
            "source": f"Desc {format_uuid_label(desc.uuid)} (0x{handle:04X})",
            "handle": handle,
            "uuid": desc.uuid,
            "hex": _bytes_to_hex(raw),
            "utf8": _safe_utf8(raw),
            "length": len(raw),
            "timestamp": time.time(),
        }
        await self._emit("ble_packet", pkt)
        return pkt

    async def write_descriptor(self, handle: int, data: bytes) -> dict[str, Any]:
        if not self.is_connected:
            raise RuntimeError("当前未连接 BLE 设备")
        desc = self._desc_by_handle.get(handle)
        if desc is None:
            raise KeyError(f"未找到描述符 Handle {handle}")
        if self._sim_client is not None:
            await self._sim_client.write_gatt_descriptor(handle, data)
        else:
            await self._client.write_gatt_descriptor(desc, data)
        pkt = {
            "direction": "TX",
            "source": f"Desc {format_uuid_label(desc.uuid)} (0x{handle:04X})",
            "handle": handle,
            "uuid": desc.uuid,
            "hex": _bytes_to_hex(data),
            "utf8": _safe_utf8(data),
            "length": len(data),
            "timestamp": time.time(),
        }
        await self._emit("ble_packet", pkt)
        return pkt

    async def pair_device(self, pair: bool = True) -> dict[str, Any]:
        if not self.is_connected:
            raise RuntimeError("当前未连接 BLE 设备")
        if self._sim_client is not None:
            return {"paired": pair, "message": "模拟设备配对状态已更新"}
        if pair:
            ok = await self._client.pair()
            return {"paired": bool(ok), "message": "已发起系统配对" if ok else "配对未完成"}
        ok = await self._client.unpair()
        return {"paired": False, "message": "已取消系统配对" if ok else "取消配对未完成"}
