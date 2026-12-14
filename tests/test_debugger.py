"""End-to-end automated tests for BluePulse Bluetooth Debugger."""

from __future__ import annotations

import asyncio
from pathlib import Path
import sys
import unittest

from aiohttp.test_utils import AioHTTPTestCase

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import DebuggerApp, parse_payload
from lan_mobile import create_tls_context, get_local_ipv4s, make_qr_svg
from sig_uuids import format_uuid_label, lookup_company


class UnitHelpersTest(unittest.TestCase):
    def test_sig_uuids(self) -> None:
        self.assertEqual(format_uuid_label("0000180f-0000-1000-8000-00805f9b34fb"), "Battery Service (0x180F)")
        self.assertEqual(format_uuid_label("6E400001-B5A3-F393-E0A9-E50E24DCCA9E"), "Nordic UART Service (NUS)")
        self.assertEqual(lookup_company(0x02E5), "Espressif Inc.")
        self.assertEqual(lookup_company(0x004C), "Apple, Inc.")

    def test_parse_payload_hex_and_utf8(self) -> None:
        self.assertEqual(parse_payload("AA 55 01 02", fmt="hex"), b"\xaa\x55\x01\x02")
        self.assertEqual(parse_payload("0x01, 0x03, 0xFF", fmt="hex"), b"\x01\x03\xff")
        self.assertEqual(parse_payload("aabbcc", fmt="hex"), b"\xaa\xbb\xcc")
        with self.assertRaises(ValueError):
            parse_payload("AA 5", fmt="hex")
        with self.assertRaises(ValueError):
            parse_payload("AA ZZ", fmt="hex")
        with self.assertRaises(ValueError):
            parse_payload("   ", fmt="hex")

        self.assertEqual(
            parse_payload(r"AT\x0D", fmt="utf8", line_ending="lf", escape=True),
            b"AT\r\n",
        )
        self.assertEqual(
            parse_payload("AT+VER?", fmt="utf8", line_ending="crlf", escape=False),
            b"AT+VER?\r\n",
        )


class DebuggerServerTest(AioHTTPTestCase):
    async def get_application(self):
        self.controller = DebuggerApp()
        return self.controller.build_web_app()

    async def test_static_assets_and_state(self) -> None:
        r_idx = await self.client.get("/")
        self.assertEqual(r_idx.status, 200)
        html = await r_idx.text()
        self.assertIn("BluePulse", html)

        r_js = await self.client.get("/app.js")
        self.assertEqual(r_js.status, 200)
        r_wbt = await self.client.get("/web_bt.js")
        self.assertEqual(r_wbt.status, 200)
        r_css = await self.client.get("/styles.css")
        self.assertEqual(r_css.status, 200)
        r_manifest = await self.client.get("/manifest.json")
        self.assertEqual(r_manifest.status, 200)
        r_mobile = await self.client.get("/mobile")
        self.assertEqual(r_mobile.status, 200)
        r_icon = await self.client.get("/icon-192.png")
        self.assertEqual(r_icon.status, 200)

        r_state = await self.client.get("/api/state")
        self.assertEqual(r_state.status, 200)
        payload = await r_state.json()
        self.assertTrue(payload["ok"])
        self.assertIn("ble", payload)
        self.assertIn("spp", payload)

    async def test_ble_simulator_and_ws_stream(self) -> None:
        async with self.client.ws_connect("/ws") as ws:
            snap = await ws.receive_json()
            self.assertEqual(snap["event"], "snapshot")

            r_conn = await self.client.post("/api/ble/connect", json={"simulate": True})
            self.assertEqual(r_conn.status, 200)
            conn_data = await r_conn.json()
            self.assertTrue(conn_data["ok"])
            self.assertEqual(conn_data["mtu"], 247)
            self.assertGreaterEqual(len(conn_data["services"]), 3)

            ev_conn = await ws.receive_json()
            self.assertEqual(ev_conn["event"], "ble_connected")

            # Read Device Name (handle 2)
            r_read = await self.client.post("/api/ble/char/read", json={"handle": 2})
            read_data = await r_read.json()
            self.assertTrue(read_data["ok"])
            self.assertEqual(read_data["packet"]["utf8"], "BluePulse-Sim-ESP32")
            ev_read = await ws.receive_json()
            self.assertEqual(ev_read["event"], "ble_packet")
            self.assertEqual(ev_read["data"]["direction"], "RX")

            # Enable Notify on NUS TX (handle 22)
            r_sub = await self.client.post("/api/ble/char/notify", json={"handle": 22, "enable": True})
            self.assertTrue((await r_sub.json())["ok"])
            ev_sub = await ws.receive_json()
            self.assertEqual(ev_sub["event"], "ble_notify_state")

            # Write "AT" on NUS RX (handle 21) -> expect TX then NOTIFY "OK\r\n"
            r_wr = await self.client.post(
                "/api/ble/char/write",
                json={"handle": 21, "payload": "AT", "format": "utf8", "line_ending": "crlf"},
            )
            self.assertTrue((await r_wr.json())["ok"])

            ev_tx = await ws.receive_json()
            ev_rx = await ws.receive_json()
            self.assertEqual(ev_tx["event"], "ble_packet")
            self.assertEqual(ev_tx["data"]["direction"], "TX")
            self.assertEqual(ev_rx["event"], "ble_packet")
            self.assertEqual(ev_rx["data"]["direction"], "NOTIFY")
            self.assertEqual(ev_rx["data"]["utf8"], "OK\r\n")

            # Write Modbus HEX frame
            r_mod = await self.client.post(
                "/api/ble/char/write",
                json={"handle": 21, "payload": "01 03 00 00 00 02 C4 0B", "format": "hex"},
            )
            self.assertTrue((await r_mod.json())["ok"])
            ev_mtx = await ws.receive_json()
            ev_mrx = await ws.receive_json()
            self.assertEqual(ev_mtx["data"]["direction"], "TX")
            self.assertEqual(ev_mrx["data"]["direction"], "NOTIFY")
            self.assertTrue(ev_mrx["data"]["hex"].startswith("01 03 04"))

            # Descriptor read & write (handle 23 CCCD)
            r_dw = await self.client.post("/api/ble/desc/write", json={"handle": 23, "payload": "01 00", "format": "hex"})
            self.assertTrue((await r_dw.json())["ok"])
            _ = await ws.receive_json()
            r_dr = await self.client.post("/api/ble/desc/read", json={"handle": 23})
            self.assertEqual((await r_dr.json())["packet"]["hex"], "01 00")
            _ = await ws.receive_json()

            # Disconnect
            r_disc = await self.client.post("/api/ble/disconnect")
            self.assertTrue((await r_disc.json())["ok"])
            ev_disc = await ws.receive_json()
            self.assertEqual(ev_disc["event"], "ble_disconnected")

    async def test_spp_simulator_and_real_hardware_discovery(self) -> None:
        # Real system COM ports and Classic BT paired lookup
        r_ports = await self.client.get("/api/spp/ports")
        self.assertEqual(r_ports.status, 200)
        ports_data = await r_ports.json()
        self.assertTrue(ports_data["ok"])
        self.assertIsInstance(ports_data["ports"], list)

        r_cls = await self.client.post("/api/spp/discover", json={"inquiry": False})
        self.assertEqual(r_cls.status, 200)
        self.assertTrue((await r_cls.json())["ok"])

        # Real BLE scan brief start/stop on Intel adapter
        r_scan = await self.client.post("/api/ble/scan/start", json={"duration": 0, "active": True})
        self.assertEqual(r_scan.status, 200)
        await asyncio.sleep(1.0)
        r_stop = await self.client.post("/api/ble/scan/stop")
        self.assertEqual(r_stop.status, 200)

        # SPP Simulator TX/RX
        async with self.client.ws_connect("/ws") as ws:
            _ = await ws.receive_json()  # snapshot
            r_sc = await self.client.post("/api/spp/connect/serial", json={"port": "SIM_SPP", "baudrate": 115200})
            self.assertTrue((await r_sc.json())["ok"])
            ev_sc = await ws.receive_json()
            self.assertEqual(ev_sc["event"], "spp_connected")

            r_sw = await self.client.post(
                "/api/spp/write",
                json={"payload": "AT+VER?", "format": "utf8", "line_ending": "crlf"},
            )
            self.assertTrue((await r_sw.json())["ok"])
            ev_stx = await ws.receive_json()
            ev_srx = await ws.receive_json()
            self.assertEqual(ev_stx["data"]["direction"], "TX")
            self.assertEqual(ev_srx["data"]["direction"], "RX")
            self.assertIn("SPP-Sim", ev_srx["data"]["utf8"])

            r_sd = await self.client.post("/api/spp/disconnect")
            self.assertTrue((await r_sd.json())["ok"])

    async def test_lan_qr_and_tls_helpers(self) -> None:
        svg = make_qr_svg("https://192.168.1.10:18766/")
        self.assertIn("<svg", svg)
        self.assertIn("<path", svg)
        ips = get_local_ipv4s()
        ctx = create_tls_context(ips or ["127.0.0.1"])
        self.assertIsNotNone(ctx)


if __name__ == "__main__":
    unittest.main()
