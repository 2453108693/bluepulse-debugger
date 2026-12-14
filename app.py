"""BluePulse Bluetooth Debugger Server (BLE GATT + Classic Bluetooth SPP / RFCOMM)."""

from __future__ import annotations

import argparse
import asyncio
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from typing import Any
import webbrowser

from aiohttp import WSMsgType, web

from ble_manager import BLEManager, SIM_BLE_ADDRESS
from lan_mobile import create_tls_context, get_local_ipv4s, make_qr_svg
from spp_manager import SPPManager


def _resolve_static_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "static"
    return Path(__file__).resolve().parent / "static"


STATIC_DIR = _resolve_static_dir()

_ESCAPE_RE = re.compile(r"\\([rnt\\]|x[0-9A-Fa-f]{2})")


def parse_payload(
    raw: str,
    fmt: str = "hex",
    line_ending: str = "none",
    escape: bool = False,
) -> bytes:
    """Convert user-entered HEX or UTF-8 string into raw bytes with strict validation."""
    if fmt == "hex":
        cleaned = re.sub(r"0[xX]", "", raw)
        cleaned = re.sub(r"[\s,:\-_]+", "", cleaned)
        if not cleaned:
            raise ValueError("发送内容不能为空")
        if re.search(r"[^0-9A-Fa-f]", cleaned):
            bad = sorted(set(re.findall(r"[^0-9A-Fa-f]", cleaned)))
            raise ValueError(f"HEX 格式包含非法字符: {' '.join(bad)}")
        if len(cleaned) % 2 != 0:
            raise ValueError("HEX 字节长度必须为偶数（每字节 2 位十六进制）")
        return bytes.fromhex(cleaned)

    if fmt == "utf8":
        text = raw
        if escape:
            def _repl(match: re.Match[str]) -> str:
                token = match.group(1)
                if token == "r":
                    return "\r"
                if token == "n":
                    return "\n"
                if token == "t":
                    return "\t"
                if token == "\\":
                    return "\\"
                if token.startswith("x"):
                    return chr(int(token[1:], 16))
                return match.group(0)

            text = _ESCAPE_RE.sub(_repl, text)

        suffix_map = {"none": "", "lf": "\n", "cr": "\r", "crlf": "\r\n"}
        suffix = suffix_map.get(line_ending, "")
        data = (text + suffix).encode("utf-8")
        if not data:
            raise ValueError("发送内容不能为空")
        return data

    raise ValueError(f"不支持的数据格式: {fmt}")


class DebuggerApp:
    """Coordinates BLEManager, SPPManager, WebSocket clients, and HTTP routes."""

    def __init__(self, auto_exit_on_ws_close: bool = False) -> None:
        self.ws_clients: set[web.WebSocketResponse] = set()
        self.ble = BLEManager(self.broadcast)
        self.spp = SPPManager(self.broadcast)
        self.shutdown_event = asyncio.Event()
        self._auto_exit_on_ws_close = auto_exit_on_ws_close
        self._has_had_ws_client = False
        self._idle_exit_task: asyncio.Task[None] | None = None
        self._runner: web.AppRunner | None = None
        self._host = "127.0.0.1"
        self._http_port = 18765
        self._lan_http_port: int | None = None
        self._lan_https_port: int | None = None
        self._lan_enabled = False

    async def broadcast(self, event: str, data: dict[str, Any]) -> None:
        if not self.ws_clients:
            return
        payload = {"event": event, "data": data, "ts": time.time()}
        dead: list[web.WebSocketResponse] = []
        for ws in list(self.ws_clients):
            if ws.closed:
                dead.append(ws)
                continue
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.ws_clients.discard(ws)

    def build_web_app(self) -> web.Application:
        app = web.Application()
        app.on_startup.append(self._on_startup)
        app.on_cleanup.append(self._on_cleanup)

        app.router.add_get("/", self._handle_index)
        app.router.add_get("/mobile", self._handle_index)
        app.router.add_get("/ws", self._handle_ws)
        app.router.add_get("/api/state", self._handle_state)
        app.router.add_post("/api/mobile/enable", self._handle_mobile_enable)
        app.router.add_post("/api/shutdown", self._handle_shutdown)

        # BLE routes
        app.router.add_post("/api/ble/scan/start", self._handle_ble_scan_start)
        app.router.add_post("/api/ble/scan/stop", self._handle_ble_scan_stop)
        app.router.add_post("/api/ble/scan/clear", self._handle_ble_scan_clear)
        app.router.add_post("/api/ble/connect", self._handle_ble_connect)
        app.router.add_post("/api/ble/disconnect", self._handle_ble_disconnect)
        app.router.add_post("/api/ble/pair", self._handle_ble_pair)
        app.router.add_post("/api/ble/char/read", self._handle_ble_char_read)
        app.router.add_post("/api/ble/char/write", self._handle_ble_char_write)
        app.router.add_post("/api/ble/char/notify", self._handle_ble_char_notify)
        app.router.add_post("/api/ble/desc/read", self._handle_ble_desc_read)
        app.router.add_post("/api/ble/desc/write", self._handle_ble_desc_write)

        # Classic Bluetooth SPP / Serial / RFCOMM routes
        app.router.add_get("/api/spp/ports", self._handle_spp_ports)
        app.router.add_post("/api/spp/discover", self._handle_spp_discover)
        app.router.add_post("/api/spp/connect/serial", self._handle_spp_connect_serial)
        app.router.add_post("/api/spp/connect/rfcomm", self._handle_spp_connect_rfcomm)
        app.router.add_post("/api/spp/disconnect", self._handle_spp_disconnect)
        app.router.add_post("/api/spp/write", self._handle_spp_write)
        app.router.add_post("/api/spp/lines", self._handle_spp_lines)

        app.router.add_static("/static/", STATIC_DIR, show_index=False)
        app.router.add_static("/", STATIC_DIR, show_index=False)
        return app

    async def _on_startup(self, app: web.Application) -> None:
        _ = app
        loop = asyncio.get_running_loop()
        self.ble.attach_loop(loop)
        self.spp.attach_loop(loop)

    async def _on_cleanup(self, app: web.Application) -> None:
        _ = app
        if self._idle_exit_task is not None:
            self._idle_exit_task.cancel()
            self._idle_exit_task = None
        await self.ble.stop_scan()
        await self.ble.disconnect(silent=True)
        await self.spp.disconnect(silent=True)
        for ws in list(self.ws_clients):
            await ws.close()
        self.ws_clients.clear()

    async def _handle_index(self, request: web.Request) -> web.StreamResponse:
        _ = request
        return web.FileResponse(STATIC_DIR / "index.html")

    async def _handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=25.0)
        await ws.prepare(request)
        self.ws_clients.add(ws)
        self._has_had_ws_client = True
        if self._idle_exit_task is not None:
            self._idle_exit_task.cancel()
            self._idle_exit_task = None
        try:
            await ws.send_json({
                "event": "snapshot",
                "data": {
                    "ble": self.ble.get_snapshot(),
                    "spp": self.spp.get_snapshot(),
                    "sim_ble_address": SIM_BLE_ADDRESS,
                },
                "ts": time.time(),
            })
            async for msg in ws:
                if msg.type == WSMsgType.TEXT and msg.data == "ping":
                    await ws.send_str("pong")
                elif msg.type == WSMsgType.ERROR:
                    break
        finally:
            self.ws_clients.discard(ws)
            if (
                self._auto_exit_on_ws_close
                and self._has_had_ws_client
                and len(self.ws_clients) == 0
                and not self.shutdown_event.is_set()
            ):
                self._idle_exit_task = asyncio.create_task(self._graceful_idle_shutdown())
        return ws

    async def _graceful_idle_shutdown(self) -> None:
        try:
            await asyncio.sleep(5.0)
            if len(self.ws_clients) == 0:
                self.shutdown_event.set()
        except asyncio.CancelledError:
            pass

    async def _handle_state(self, request: web.Request) -> web.Response:
        _ = request
        return web.json_response({
            "ok": True,
            "ble": self.ble.get_snapshot(),
            "spp": self.spp.get_snapshot(),
            "sim_ble_address": SIM_BLE_ADDRESS,
        })

    async def _handle_shutdown(self, request: web.Request) -> web.Response:
        _ = request
        self.shutdown_event.set()
        return web.json_response({"ok": True, "message": "服务正在关闭"})

    async def enable_lan_mobile(self) -> dict[str, Any]:
        """Enable LAN HTTP + HTTPS listeners and generate scannable mobile QR URLs."""
        ips = get_local_ipv4s()
        if not ips:
            raise RuntimeError("未检测到本机局域网 IPv4 地址，请先连接 Wi-Fi 或有线局域网")

        if self._runner is not None and not self._lan_enabled:
            if self._host == "0.0.0.0":
                self._lan_http_port = self._http_port
            else:
                http_bound = False
                for ip in ips:
                    try:
                        s = web.TCPSite(self._runner, ip, self._http_port)
                        await s.start()
                        http_bound = True
                    except OSError:
                        pass
                if http_bound:
                    self._lan_http_port = self._http_port
                else:
                    for cand in range(self._http_port + 2, self._http_port + 30):
                        try:
                            s = web.TCPSite(self._runner, "0.0.0.0", cand)
                            await s.start()
                            self._lan_http_port = cand
                            break
                        except OSError:
                            continue

            ssl_ctx = create_tls_context(ips)
            for cand in range(self._http_port + 1, self._http_port + 40):
                if cand == self._lan_http_port:
                    continue
                try:
                    s_tls = web.TCPSite(self._runner, "0.0.0.0", cand, ssl_context=ssl_ctx)
                    await s_tls.start()
                    self._lan_https_port = cand
                    break
                except OSError:
                    continue
            self._lan_enabled = True

        primary_ip = ips[0]
        targets: list[dict[str, str]] = []
        if self._lan_https_port:
            https_url = f"https://{primary_ip}:{self._lan_https_port}/"
            targets.append({
                "title": "HTTPS 手机版（推荐：Web Bluetooth + 遥控）",
                "url": https_url,
                "qr_svg": make_qr_svg(https_url),
                "desc": "安卓 Chrome 扫码并信任自签名证书后，支持直接调用手机蓝牙，也可遥控电脑蓝牙",
            })
        if self._lan_http_port:
            http_url = f"http://{primary_ip}:{self._lan_http_port}/"
            targets.append({
                "title": "HTTP 局域网遥控（免证书确认）",
                "url": http_url,
                "qr_svg": make_qr_svg(http_url),
                "desc": "适合 iPhone / 安卓直接扫码遥控电脑端 BLE 与经典蓝牙 SPP 串口",
            })
        return {"ips": ips, "targets": targets}

    async def _handle_mobile_enable(self, request: web.Request) -> web.Response:
        _ = request
        try:
            res = await self.enable_lan_mobile()
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _json_body(self, request: web.Request) -> dict[str, Any]:
        try:
            data = await request.json()
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    async def _handle_ble_scan_start(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        duration = float(body.get("duration", 0) or 0)
        active = bool(body.get("active", True))
        try:
            res = await self.ble.start_scan(duration=duration, active=active)
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_scan_stop(self, request: web.Request) -> web.Response:
        _ = request
        res = await self.ble.stop_scan()
        return web.json_response({"ok": True, **res})

    async def _handle_ble_scan_clear(self, request: web.Request) -> web.Response:
        _ = request
        self.ble.clear_devices()
        await self.broadcast("ble_devices_cleared", {})
        return web.json_response({"ok": True})

    async def _handle_ble_connect(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        address = str(body.get("address", "")).strip()
        simulate = bool(body.get("simulate", False))
        pair = bool(body.get("pair", False))
        timeout = float(body.get("timeout", 15.0) or 15.0)
        if not address and not simulate:
            return web.json_response({"ok": False, "error": "缺少设备地址"}, status=400)
        try:
            res = await self.ble.connect(address=address, timeout=timeout, pair=pair, simulate=simulate)
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_disconnect(self, request: web.Request) -> web.Response:
        _ = request
        res = await self.ble.disconnect()
        return web.json_response({"ok": True, **res})

    async def _handle_ble_pair(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        pair = bool(body.get("pair", True))
        try:
            res = await self.ble.pair_device(pair=pair)
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_char_read(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        try:
            handle = int(body["handle"])
            pkt = await self.ble.read_char(handle)
            return web.json_response({"ok": True, "packet": pkt})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_char_write(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        try:
            handle = int(body["handle"])
            raw = str(body.get("payload", ""))
            fmt = str(body.get("format", "hex"))
            line_ending = str(body.get("line_ending", "none"))
            escape = bool(body.get("escape", False))
            response_mode = str(body.get("response_mode", "auto"))
            data = parse_payload(raw, fmt=fmt, line_ending=line_ending, escape=escape)
            pkt = await self.ble.write_char(handle, data, response_mode=response_mode)
            return web.json_response({"ok": True, "packet": pkt})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_char_notify(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        try:
            handle = int(body["handle"])
            enable = bool(body.get("enable", True))
            res = await self.ble.toggle_notify(handle, enable)
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_desc_read(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        try:
            handle = int(body["handle"])
            pkt = await self.ble.read_descriptor(handle)
            return web.json_response({"ok": True, "packet": pkt})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_ble_desc_write(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        try:
            handle = int(body["handle"])
            raw = str(body.get("payload", ""))
            fmt = str(body.get("format", "hex"))
            data = parse_payload(raw, fmt=fmt)
            pkt = await self.ble.write_descriptor(handle, data)
            return web.json_response({"ok": True, "packet": pkt})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_spp_ports(self, request: web.Request) -> web.Response:
        _ = request
        ports = await self.spp.refresh_ports()
        return web.json_response({"ok": True, "ports": ports})

    async def _handle_spp_discover(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        inquiry = bool(body.get("inquiry", False))
        try:
            devices = await self.spp.discover_classic(inquiry=inquiry)
            return web.json_response({"ok": True, "devices": devices})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_spp_connect_serial(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        port = str(body.get("port", "")).strip()
        if not port:
            return web.json_response({"ok": False, "error": "请选择串口号"}, status=400)
        try:
            res = await self.spp.connect_serial(
                port=port,
                baudrate=int(body.get("baudrate", 115200)),
                bytesize=int(body.get("bytesize", 8)),
                parity=str(body.get("parity", "N")),
                stopbits=float(body.get("stopbits", 1.0)),
                dtr=bool(body.get("dtr", True)),
                rts=bool(body.get("rts", True)),
            )
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_spp_connect_rfcomm(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        address = str(body.get("address", "")).strip()
        channel = int(body.get("channel", 1) or 1)
        if not address:
            return web.json_response({"ok": False, "error": "请输入蓝牙 MAC 地址"}, status=400)
        try:
            res = await self.spp.connect_rfcomm(address=address, channel=channel)
            return web.json_response({"ok": True, **res})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_spp_disconnect(self, request: web.Request) -> web.Response:
        _ = request
        res = await self.spp.disconnect()
        return web.json_response({"ok": True, **res})

    async def _handle_spp_write(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        try:
            raw = str(body.get("payload", ""))
            fmt = str(body.get("format", "hex"))
            line_ending = str(body.get("line_ending", "none"))
            escape = bool(body.get("escape", False))
            data = parse_payload(raw, fmt=fmt, line_ending=line_ending, escape=escape)
            pkt = await self.spp.write(data)
            return web.json_response({"ok": True, "packet": pkt})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400)

    async def _handle_spp_lines(self, request: web.Request) -> web.Response:
        body = await self._json_body(request)
        dtr = body.get("dtr")
        rts = body.get("rts")
        res = await self.spp.set_control_lines(dtr=dtr, rts=rts)
        return web.json_response({"ok": True, **res})


def _find_edge_executable() -> str | None:
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    for path in candidates:
        if path and Path(path).exists():
            return path
    return None


def open_app_window(url: str) -> None:
    edge = _find_edge_executable()
    if edge:
        try:
            profile_dir = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "BluePulse" / "EdgeProfile"
            profile_dir.mkdir(parents=True, exist_ok=True)
            subprocess.Popen(
                [
                    edge,
                    f"--app={url}",
                    f"--user-data-dir={profile_dir}",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--window-size=1420,900",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return
        except OSError:
            pass
    webbrowser.open(url)


async def run_server(
    host: str,
    port: int,
    open_browser: bool,
    auto_exit: bool = False,
    lan_mode: bool = False,
) -> None:
    controller = DebuggerApp(auto_exit_on_ws_close=auto_exit)
    web_app = controller.build_web_app()
    runner = web.AppRunner(web_app)
    await runner.setup()
    controller._runner = runner

    listen_host = "0.0.0.0" if lan_mode else host
    bound_port = port
    site: web.TCPSite | None = None
    for candidate in range(port, port + 20):
        try:
            site = web.TCPSite(runner, listen_host, candidate)
            await site.start()
            bound_port = candidate
            break
        except OSError:
            continue

    if site is None:
        await runner.cleanup()
        raise RuntimeError(f"无法绑定 {listen_host}:{port}..{port + 19}")

    controller._host = listen_host
    controller._http_port = bound_port

    local_url = f"http://127.0.0.1:{bound_port}"
    print(f"[BluePulse] 蓝牙调试工作台已启动: {local_url}", flush=True)
    if lan_mode:
        try:
            lan_info = await controller.enable_lan_mobile()
            for t in lan_info["targets"]:
                print(f"[BluePulse] {t['title']}: {t['url']}", flush=True)
        except Exception as exc:
            print(f"[BluePulse] 局域网手机模式初始化提示: {exc}", flush=True)
    print("[BluePulse] 按 Ctrl+C 或在界面右上角点击「关闭服务」退出。", flush=True)

    if open_browser:
        open_app_window(local_url)

    try:
        await controller.shutdown_event.wait()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        await runner.cleanup()


def _ensure_stdio() -> None:
    if sys.stdout is not None and sys.stderr is not None:
        if sys.platform == "win32":
            try:
                sys.stdout.reconfigure(encoding="utf-8", errors="replace")
                sys.stderr.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
        return
    log_dir = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "BluePulse"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_fh = open(log_dir / "bluepulse.log", "a", encoding="utf-8", errors="replace")
    if sys.stdout is None:
        sys.stdout = log_fh
    if sys.stderr is None:
        sys.stderr = log_fh


def main() -> None:
    had_console = sys.stdout is not None
    _ensure_stdio()
    parser = argparse.ArgumentParser(description="BluePulse 蓝牙调试工作台")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18765)
    parser.add_argument("--lan", action="store_true", help="开启局域网 HTTP + HTTPS 手机扫码访问")
    parser.add_argument("--no-browser", action="store_true", help="只启动服务，不自动弹窗")
    args = parser.parse_args()

    open_browser = not args.no_browser
    auto_exit = open_browser and (not had_console or getattr(sys, "frozen", False))
    try:
        asyncio.run(
            run_server(
                args.host,
                args.port,
                open_browser=open_browser,
                auto_exit=auto_exit,
                lan_mode=bool(args.lan),
            )
        )
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
