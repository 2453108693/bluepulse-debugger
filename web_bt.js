(() => {
  "use strict";

  const BASE_SUFFIX = "-0000-1000-8000-00805f9b34fb";

  const STD_SERVICES = {
    "1800": "Generic Access",
    "1801": "Generic Attribute",
    "1802": "Immediate Alert",
    "1803": "Link Loss",
    "1804": "Tx Power",
    "1805": "Current Time",
    "180a": "Device Information",
    "180d": "Heart Rate",
    "180f": "Battery Service",
    "1810": "Blood Pressure",
    "1812": "Human Interface Device (HID)",
    "1816": "Cycling Speed and Cadence",
    "1818": "Cycling Power",
    "181a": "Environmental Sensing",
    "1826": "Fitness Machine",
    "fe95": "Xiaomi Inc. Service",
    "ffe0": "HM-10 / Serial Transparent UART",
    "fff0": "Custom Vendor Service (FFF0)",
  };

  const CUSTOM_UUIDS = {
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART Service (NUS)",
    "6e400002-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART RX (Write)",
    "6e400003-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART TX (Notify)",
    "0000ffe1-0000-1000-8000-00805f9b34fb": "HM-10 Serial RX/TX (FFE1)",
    "0000ffe2-0000-1000-8000-00805f9b34fb": "HM-10 Serial Control (FFE2)",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455": "Microchip Transparent UART Service",
    "49535343-1e4d-4bd9-ba61-23c647249616": "Microchip Transparent TX",
    "49535343-8841-43f4-a8d4-ecbe34729bb3": "Microchip Transparent RX",
    "8653000a-43e6-47b7-9cb0-5fc21d4ae340": "Telink SPP/UART Service",
  };

  const STD_CHARS = {
    "2a00": "Device Name",
    "2a01": "Appearance",
    "2a07": "Tx Power Level",
    "2a19": "Battery Level",
    "2a24": "Model Number String",
    "2a25": "Serial Number String",
    "2a26": "Firmware Revision String",
    "2a27": "Hardware Revision String",
    "2a28": "Software Revision String",
    "2a29": "Manufacturer Name String",
    "2a37": "Heart Rate Measurement",
    "2a6e": "Temperature",
    "2a6f": "Humidity",
    "ffe1": "Serial Data (FFE1)",
    "ffe2": "Serial Config (FFE2)",
    "fff1": "Custom Characteristic (FFF1)",
    "fff2": "Custom Characteristic (FFF2)",
  };

  const STD_DESCS = {
    "2900": "Characteristic Extended Properties",
    "2901": "Characteristic User Description",
    "2902": "Client Characteristic Configuration (CCCD)",
    "2903": "Server Characteristic Configuration",
    "2904": "Characteristic Presentation Format",
  };

  const DEFAULT_OPTIONAL_SERVICES = [
    0x1800, 0x1801, 0x1802, 0x1803, 0x1804, 0x180a, 0x180d, 0x180f,
    0x1810, 0x1812, 0x1816, 0x1818, 0x181a, 0x1826,
    0xfe95, 0xffe0, 0xfff0,
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455",
    "8653000a-43e6-47b7-9cb0-5fc21d4ae340",
    "0003cdd0-0000-1000-8000-00805f9b0131",
  ];

  function formatUuidLabel(uuidStr) {
    const low = String(uuidStr || "").trim().toLowerCase();
    if (CUSTOM_UUIDS[low]) return CUSTOM_UUIDS[low];
    let short = null;
    if (low.length === 4) short = low;
    else if (low.length === 8 && low.startsWith("0000")) short = low.slice(4);
    else if (low.endsWith(BASE_SUFFIX) && low.startsWith("0000") && low.length === 36) short = low.slice(4, 8);
    if (short) {
      if (STD_SERVICES[short]) return `${STD_SERVICES[short]} (0x${short.toUpperCase()})`;
      if (STD_CHARS[short]) return `${STD_CHARS[short]} (0x${short.toUpperCase()})`;
      if (STD_DESCS[short]) return `${STD_DESCS[short]} (0x${short.toUpperCase()})`;
    }
    return "Custom UUID";
  }

  function normalizeServiceUuid(token) {
    const t = token.trim().toLowerCase();
    if (!t) return null;
    if (/^(0x)?[0-9a-f]{4}$/.test(t)) {
      return parseInt(t.replace(/^0x/, ""), 16);
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)) {
      return t;
    }
    return null;
  }

  function bytesToHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  }

  function safeUtf8(bytes) {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch (_) {
      return "";
    }
  }

  function modbusCrc16(bytes) {
    let crc = 0xffff;
    for (const b of bytes) {
      crc ^= b;
      for (let i = 0; i < 8; i++) {
        crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
      }
    }
    return new Uint8Array([crc & 0xff, (crc >> 8) & 0xff]);
  }

  class BrowserBluetoothEngine {
    constructor(onEvent) {
      this.onEvent = onEvent;
      this.bleSim = false;
      this.bleDevice = null;
      this.bleServer = null;
      this.charByHandle = new Map();
      this.descByHandle = new Map();
      this.notifyHandlers = new Map();
      this.simChars = new Map();
      this.simDescs = new Map();
      this.simNotifies = new Set();
      this.simBattery = 92;
      this.simBatteryTimer = null;

      this.sppConnected = false;
      this.sppSim = false;
      this.serialPort = null;
      this.serialReader = null;
      this.serialReading = false;
      this.sppRxBytes = 0;
      this.sppTxBytes = 0;
    }

    emit(event, data) {
      if (data && typeof data === "object" && data.timestamp == null) {
        data.timestamp = Date.now() / 1000;
      }
      this.onEvent(event, data, Date.now() / 1000);
    }

    getCapabilities() {
      return {
        isSecureContext: Boolean(window.isSecureContext),
        hasWebBluetooth: Boolean(navigator.bluetooth),
        hasWebSerial: Boolean(navigator.serial),
      };
    }

    // ---------- BLE (Web Bluetooth + Pure JS Sim) ----------
    async connectBle({ simulate = false, namePrefix = "", customServicesText = "" } = {}) {
      await this.disconnectBle(true);

      if (simulate) {
        return this._connectSimBle();
      }

      if (!navigator.bluetooth) {
        const hint = window.isSecureContext
          ? "当前浏览器不支持 Web Bluetooth（请使用 Chrome / Edge，iOS Safari 不支持）"
          : "Web Bluetooth 需要 HTTPS 安全上下文，请使用 https:// 访问或切换到「模拟 BLE」";
        throw new Error(hint);
      }

      const extraUuids = (customServicesText || "")
        .split(/[\s,;]+/)
        .map(normalizeServiceUuid)
        .filter((v) => v !== null);
      const optionalServices = Array.from(new Set([...DEFAULT_OPTIONAL_SERVICES, ...extraUuids]));

      const filters = [];
      if (namePrefix && namePrefix.trim()) {
        filters.push({ namePrefix: namePrefix.trim() });
      }
      if (extraUuids.length > 0 && filters.length === 0 && !namePrefix) {
        // Keep acceptAllDevices unless user explicitly filters by namePrefix
      }

      const requestOpts = filters.length > 0
        ? { filters, optionalServices }
        : { acceptAllDevices: true, optionalServices };

      const device = await navigator.bluetooth.requestDevice(requestOpts);
      this.bleDevice = device;
      this.bleSim = false;

      const onDisc = () => {
        if (this.bleDevice !== device) return;
        this._resetBleState();
        this.emit("ble_disconnected", { address: device.id || "WebBT", reason: "蓝牙设备已断开" });
      };
      device.addEventListener("gattserverdisconnected", onDisc, { once: true });

      this.emit("ble_connecting", { address: device.id || "WebBT", name: device.name || "(未命名 BLE 设备)" });
      const server = await device.gatt.connect();
      this.bleServer = server;

      const rawServices = await server.getPrimaryServices();
      const services = [];
      let handleSeq = 1;

      for (const svc of rawServices) {
        const svcHandle = handleSeq++;
        let rawChars = [];
        try {
          rawChars = await svc.getCharacteristics();
        } catch (_) {
          rawChars = [];
        }
        const charsOut = [];
        for (const ch of rawChars) {
          const chHandle = handleSeq++;
          this.charByHandle.set(chHandle, ch);

          const props = [];
          if (ch.properties.read) props.push("read");
          if (ch.properties.write) props.push("write");
          if (ch.properties.writeWithoutResponse) props.push("write-without-response");
          if (ch.properties.notify) props.push("notify");
          if (ch.properties.indicate) props.push("indicate");

          let rawDescs = [];
          try {
            rawDescs = await ch.getDescriptors();
          } catch (_) {
            rawDescs = [];
          }
          const descsOut = [];
          for (const d of rawDescs) {
            const dHandle = handleSeq++;
            this.descByHandle.set(dHandle, d);
            descsOut.push({
              handle: dHandle,
              uuid: d.uuid,
              label: formatUuidLabel(d.uuid),
            });
          }

          charsOut.push({
            handle: chHandle,
            uuid: ch.uuid,
            label: formatUuidLabel(ch.uuid),
            properties: props,
            max_write_without_response_size: null,
            notifying: false,
            descriptors: descsOut,
          });
        }
        services.push({
          handle: svcHandle,
          uuid: svc.uuid,
          label: formatUuidLabel(svc.uuid),
          characteristics: charsOut,
        });
      }

      const payload = {
        connected: true,
        is_sim: false,
        address: device.id || "WebBT",
        name: device.name || "(未命名 Web Bluetooth 设备)",
        mtu: null,
        services,
        active_notifies: [],
      };
      this.emit("ble_connected", payload);
      return payload;
    }

    _connectSimBle() {
      this.bleSim = true;
      this.simBattery = 92;
      const enc = new TextEncoder();
      const services = [
        {
          handle: 1,
          uuid: "00001800-0000-1000-8000-00805f9b34fb",
          label: formatUuidLabel("00001800-0000-1000-8000-00805f9b34fb"),
          characteristics: [
            {
              handle: 2,
              uuid: "00002a00-0000-1000-8000-00805f9b34fb",
              label: formatUuidLabel("00002a00-0000-1000-8000-00805f9b34fb"),
              properties: ["read"],
              max_write_without_response_size: 244,
              notifying: false,
              descriptors: [],
              _value: enc.encode("BluePulse-Sim-ESP32"),
            },
          ],
        },
        {
          handle: 10,
          uuid: "0000180f-0000-1000-8000-00805f9b34fb",
          label: formatUuidLabel("0000180f-0000-1000-8000-00805f9b34fb"),
          characteristics: [
            {
              handle: 11,
              uuid: "00002a19-0000-1000-8000-00805f9b34fb",
              label: formatUuidLabel("00002a19-0000-1000-8000-00805f9b34fb"),
              properties: ["read", "notify"],
              max_write_without_response_size: 244,
              notifying: false,
              descriptors: [
                { handle: 12, uuid: "00002902-0000-1000-8000-00805f9b34fb", label: formatUuidLabel("2902"), _value: new Uint8Array([0, 0]) },
              ],
              _value: new Uint8Array([this.simBattery]),
            },
          ],
        },
        {
          handle: 20,
          uuid: "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
          label: formatUuidLabel("6e400001-b5a3-f393-e0a9-e50e24dcca9e"),
          characteristics: [
            {
              handle: 21,
              uuid: "6e400002-b5a3-f393-e0a9-e50e24dcca9e",
              label: formatUuidLabel("6e400002-b5a3-f393-e0a9-e50e24dcca9e"),
              properties: ["write", "write-without-response"],
              max_write_without_response_size: 244,
              notifying: false,
              descriptors: [],
              _value: new Uint8Array(0),
            },
            {
              handle: 22,
              uuid: "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
              label: formatUuidLabel("6e400003-b5a3-f393-e0a9-e50e24dcca9e"),
              properties: ["notify", "read"],
              max_write_without_response_size: 244,
              notifying: false,
              descriptors: [
                { handle: 23, uuid: "00002902-0000-1000-8000-00805f9b34fb", label: formatUuidLabel("2902"), _value: new Uint8Array([0, 0]) },
                { handle: 24, uuid: "00002901-0000-1000-8000-00805f9b34fb", label: formatUuidLabel("2901"), _value: enc.encode("Nordic UART TX Stream") },
              ],
              _value: enc.encode("READY\r\n"),
            },
          ],
        },
      ];

      this.simChars.clear();
      this.simDescs.clear();
      for (const s of services) {
        for (const c of s.characteristics) {
          this.simChars.set(c.handle, c);
          for (const d of c.descriptors) this.simDescs.set(d.handle, d);
        }
      }

      const payload = {
        connected: true,
        is_sim: true,
        address: "SIM:EC:59:32:00:01",
        name: "BluePulse-Sim-ESP32",
        mtu: 247,
        services,
        active_notifies: [],
      };
      this.emit("ble_connected", payload);
      return payload;
    }

    async disconnectBle(silent = false) {
      const addr = this.bleSim ? "SIM:EC:59:32:00:01" : (this.bleDevice?.id || "WebBT");
      const wasConnected = this.bleSim || Boolean(this.bleDevice?.gatt?.connected);
      const dev = this.bleDevice;
      this._resetBleState();
      if (dev?.gatt?.connected) {
        try { dev.gatt.disconnect(); } catch (_) {}
      }
      if (!silent && wasConnected) {
        this.emit("ble_disconnected", { address: addr, reason: "主动断开" });
      }
    }

    _resetBleState() {
      if (this.simBatteryTimer) {
        clearInterval(this.simBatteryTimer);
        this.simBatteryTimer = null;
      }
      for (const [handle, fn] of this.notifyHandlers.entries()) {
        const ch = this.charByHandle.get(handle);
        if (ch) {
          try { ch.removeEventListener("characteristicvaluechanged", fn); } catch (_) {}
        }
      }
      this.notifyHandlers.clear();
      this.charByHandle.clear();
      this.descByHandle.clear();
      this.simChars.clear();
      this.simDescs.clear();
      this.simNotifies.clear();
      this.bleDevice = null;
      this.bleServer = null;
      this.bleSim = false;
    }

    async readChar(handle) {
      if (this.bleSim) {
        const ch = this.simChars.get(handle);
        if (!ch) throw new Error(`未找到特征值 Handle ${handle}`);
        const raw = ch._value || new Uint8Array(0);
        this.emit("ble_packet", {
          direction: "RX",
          source: `${ch.label} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
          handle,
          uuid: ch.uuid,
          hex: bytesToHex(raw),
          utf8: safeUtf8(raw),
          length: raw.length,
        });
        return;
      }
      const ch = this.charByHandle.get(handle);
      if (!ch) throw new Error(`未找到特征值 Handle ${handle}`);
      const dv = await ch.readValue();
      const raw = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      this.emit("ble_packet", {
        direction: "RX",
        source: `${formatUuidLabel(ch.uuid)} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
        handle,
        uuid: ch.uuid,
        hex: bytesToHex(raw),
        utf8: safeUtf8(raw),
        length: raw.length,
      });
    }

    async writeChar(handle, data, responseMode = "auto") {
      if (this.bleSim) {
        const ch = this.simChars.get(handle);
        if (!ch) throw new Error(`未找到特征值 Handle ${handle}`);
        ch._value = data;
        this.emit("ble_packet", {
          direction: "TX",
          source: `${ch.label} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
          handle,
          uuid: ch.uuid,
          hex: bytesToHex(data),
          utf8: safeUtf8(data),
          length: data.length,
        });
        if (handle === 21 && this.simNotifies.has(22)) {
          const reply = this._buildSimBleReply(data);
          setTimeout(() => {
            if (!this.bleSim || !this.simNotifies.has(22)) return;
            const txCh = this.simChars.get(22);
            if (txCh) txCh._value = reply;
            this.emit("ble_packet", {
              direction: "NOTIFY",
              source: `${formatUuidLabel("6e400003-b5a3-f393-e0a9-e50e24dcca9e")} (0x0016)`,
              handle: 22,
              uuid: "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
              hex: bytesToHex(reply),
              utf8: safeUtf8(reply),
              length: reply.length,
            });
          }, 30);
        }
        return;
      }

      const ch = this.charByHandle.get(handle);
      if (!ch) throw new Error(`未找到特征值 Handle ${handle}`);
      let useResp = responseMode === "with" ? true : responseMode === "without" ? false : Boolean(ch.properties.write);
      if (useResp && ch.writeValueWithResponse) {
        await ch.writeValueWithResponse(data);
      } else if (!useResp && ch.writeValueWithoutResponse) {
        await ch.writeValueWithoutResponse(data);
      } else {
        await ch.writeValue(data);
        useResp = Boolean(ch.properties.write);
      }
      this.emit("ble_packet", {
        direction: "TX",
        source: `${formatUuidLabel(ch.uuid)} (0x${handle.toString(16).toUpperCase().padStart(4, "0")}) [${useResp ? "W-Resp" : "W-NoResp"}]`,
        handle,
        uuid: ch.uuid,
        hex: bytesToHex(data),
        utf8: safeUtf8(data),
        length: data.length,
      });
    }

    _buildSimBleReply(data) {
      const enc = new TextEncoder();
      const text = safeUtf8(data).trim().toUpperCase();
      if (text === "AT") return enc.encode("OK\r\n");
      if (text === "AT+VER?") return enc.encode("+VER:BluePulse-Sim v1.0 (ESP32-S3)\r\n");
      if (text === "AT+PING") return enc.encode("+PONG\r\n");
      if (data.length >= 6 && data[0] === 0x01 && data[1] === 0x03) {
        const body = new Uint8Array([0x01, 0x03, 0x04, 0x00, 0xfe, 0x02, 0x64]);
        const crc = modbusCrc16(body);
        const out = new Uint8Array(body.length + 2);
        out.set(body);
        out.set(crc, body.length);
        return out;
      }
      const prefix = enc.encode("[SIM ECHO] ");
      const out = new Uint8Array(prefix.length + data.length);
      out.set(prefix);
      out.set(data, prefix.length);
      return out;
    }

    async toggleNotify(handle, enable) {
      if (this.bleSim) {
        const ch = this.simChars.get(handle);
        if (!ch) throw new Error(`未找到特征值 Handle ${handle}`);
        if (enable) {
          this.simNotifies.add(handle);
          if (handle === 11 && !this.simBatteryTimer) {
            this.simBatteryTimer = setInterval(() => {
              if (!this.bleSim || !this.simNotifies.has(11)) return;
              this.simBattery = this.simBattery <= 15 ? 100 : this.simBattery - 1;
              const val = new Uint8Array([this.simBattery]);
              ch._value = val;
              this.emit("ble_packet", {
                direction: "NOTIFY",
                source: `${ch.label} (0x000B)`,
                handle: 11,
                uuid: ch.uuid,
                hex: bytesToHex(val),
                utf8: safeUtf8(val),
                length: 1,
              });
            }, 3000);
          }
        } else {
          this.simNotifies.delete(handle);
          if (handle === 11 && this.simBatteryTimer) {
            clearInterval(this.simBatteryTimer);
            this.simBatteryTimer = null;
          }
        }
        this.emit("ble_notify_state", { handle, uuid: ch.uuid, enabled: enable });
        return;
      }

      const ch = this.charByHandle.get(handle);
      if (!ch) throw new Error(`未找到特征值 Handle ${handle}`);
      if (enable) {
        if (!this.notifyHandlers.has(handle)) {
          const fn = (ev) => {
            const dv = ev.target.value;
            const raw = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
            this.emit("ble_packet", {
              direction: "NOTIFY",
              source: `${formatUuidLabel(ch.uuid)} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
              handle,
              uuid: ch.uuid,
              hex: bytesToHex(raw),
              utf8: safeUtf8(raw),
              length: raw.length,
            });
          };
          await ch.startNotifications();
          ch.addEventListener("characteristicvaluechanged", fn);
          this.notifyHandlers.set(handle, fn);
        }
      } else {
        const fn = this.notifyHandlers.get(handle);
        if (fn) {
          ch.removeEventListener("characteristicvaluechanged", fn);
          this.notifyHandlers.delete(handle);
        }
        try { await ch.stopNotifications(); } catch (_) {}
      }
      this.emit("ble_notify_state", { handle, uuid: ch.uuid, enabled: enable });
    }

    async readDescriptor(handle) {
      if (this.bleSim) {
        const d = this.simDescs.get(handle);
        if (!d) throw new Error(`未找到描述符 Handle ${handle}`);
        const raw = d._value || new Uint8Array(0);
        this.emit("ble_packet", {
          direction: "RX",
          source: `Desc ${d.label} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
          handle,
          uuid: d.uuid,
          hex: bytesToHex(raw),
          utf8: safeUtf8(raw),
          length: raw.length,
        });
        return;
      }
      const d = this.descByHandle.get(handle);
      if (!d) throw new Error(`未找到描述符 Handle ${handle}`);
      const dv = await d.readValue();
      const raw = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      this.emit("ble_packet", {
        direction: "RX",
        source: `Desc ${formatUuidLabel(d.uuid)} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
        handle,
        uuid: d.uuid,
        hex: bytesToHex(raw),
        utf8: safeUtf8(raw),
        length: raw.length,
      });
    }

    async writeDescriptor(handle, data) {
      if (this.bleSim) {
        const d = this.simDescs.get(handle);
        if (!d) throw new Error(`未找到描述符 Handle ${handle}`);
        d._value = data;
        this.emit("ble_packet", {
          direction: "TX",
          source: `Desc ${d.label} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
          handle,
          uuid: d.uuid,
          hex: bytesToHex(data),
          utf8: safeUtf8(data),
          length: data.length,
        });
        return;
      }
      const d = this.descByHandle.get(handle);
      if (!d) throw new Error(`未找到描述符 Handle ${handle}`);
      await d.writeValue(data);
      this.emit("ble_packet", {
        direction: "TX",
        source: `Desc ${formatUuidLabel(d.uuid)} (0x${handle.toString(16).toUpperCase().padStart(4, "0")})`,
        handle,
        uuid: d.uuid,
        hex: bytesToHex(data),
        utf8: safeUtf8(data),
        length: data.length,
      });
    }

    // ---------- Classic SPP (Web Serial + Pure JS Sim) ----------
    async connectSerial({ simulate = false, baudrate = 115200, bytesize = 8, parity = "N", stopbits = 1, dtr = true, rts = true } = {}) {
      await this.disconnectSerial(true);
      this.sppRxBytes = 0;
      this.sppTxBytes = 0;

      if (simulate) {
        this.sppConnected = true;
        this.sppSim = true;
        this.emit("spp_connected", {
          connected: true,
          mode: "sim",
          target: "SIM_SPP (虚拟 SPP 串口)",
          rx_bytes: 0,
          tx_bytes: 0,
        });
        return;
      }

      if (!navigator.serial) {
        throw new Error("当前浏览器不支持 Web Serial API（桌面版 Chrome / Edge 支持，手机端请使用 BLE 模式或连接电脑局域网引擎）");
      }

      const port = await navigator.serial.requestPort();
      const parityMap = { N: "none", E: "even", O: "odd" };
      await port.open({
        baudRate: Number(baudrate) || 115200,
        dataBits: Number(bytesize) || 8,
        parity: parityMap[parity] || "none",
        stopBits: Number(stopbits) === 2 ? 2 : 1,
      });
      try {
        await port.setSignals({ dataTerminalReady: Boolean(dtr), requestToSend: Boolean(rts) });
      } catch (_) {}

      this.serialPort = port;
      this.sppConnected = true;
      this.sppSim = false;
      const info = port.getInfo ? port.getInfo() : {};
      const label = info.usbVendorId ? `WebSerial (VID:${info.usbVendorId.toString(16).toUpperCase()}) @ ${baudrate}` : `WebSerial @ ${baudrate}`;
      this.emit("spp_connected", {
        connected: true,
        mode: "serial",
        target: label,
        rx_bytes: 0,
        tx_bytes: 0,
      });

      this._startSerialReadLoop(port, label);
    }

    async _startSerialReadLoop(port, label) {
      this.serialReading = true;
      try {
        while (this.serialReading && port.readable) {
          const reader = port.readable.getReader();
          this.serialReader = reader;
          try {
            while (this.serialReading) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.length) {
                this.sppRxBytes += value.length;
                this.emit("spp_packet", {
                  direction: "RX",
                  source: label,
                  hex: bytesToHex(value),
                  utf8: safeUtf8(value),
                  length: value.length,
                  rx_bytes: this.sppRxBytes,
                  tx_bytes: this.sppTxBytes,
                });
              }
            }
          } finally {
            reader.releaseLock();
            this.serialReader = null;
          }
        }
      } catch (err) {
        if (this.serialReading) {
          this.emit("spp_error", { message: `串口读取中断: ${err.message}` });
          await this.disconnectSerial(false, "读取中断");
        }
      }
    }

    async setSerialLines(dtr, rts) {
      if (this.serialPort && this.serialPort.setSignals) {
        await this.serialPort.setSignals({
          dataTerminalReady: Boolean(dtr),
          requestToSend: Boolean(rts),
        });
      }
    }

    async writeSerial(data) {
      if (!this.sppConnected) throw new Error("当前未打开串口连接");
      if (this.sppSim) {
        this.sppTxBytes += data.length;
        this.emit("spp_packet", {
          direction: "TX",
          source: "SIM_SPP",
          hex: bytesToHex(data),
          utf8: safeUtf8(data),
          length: data.length,
          rx_bytes: this.sppRxBytes,
          tx_bytes: this.sppTxBytes,
        });
        setTimeout(() => {
          if (!this.sppConnected || !this.sppSim) return;
          const enc = new TextEncoder();
          const up = safeUtf8(data).trim().toUpperCase();
          let reply;
          if (up === "AT") reply = enc.encode("OK\r\n");
          else if (up === "AT+VER?") reply = enc.encode("+VER:HC-05/SPP-Sim v2.1\r\n");
          else if (up === "PING") reply = enc.encode("PONG\r\n");
          else {
            const p = enc.encode("[SPP ECHO] ");
            reply = new Uint8Array(p.length + data.length);
            reply.set(p);
            reply.set(data, p.length);
          }
          this.sppRxBytes += reply.length;
          this.emit("spp_packet", {
            direction: "RX",
            source: "SIM_SPP",
            hex: bytesToHex(reply),
            utf8: safeUtf8(reply),
            length: reply.length,
            rx_bytes: this.sppRxBytes,
            tx_bytes: this.sppTxBytes,
          });
        }, 25);
        return;
      }

      if (!this.serialPort?.writable) throw new Error("串口不可写");
      const writer = this.serialPort.writable.getWriter();
      try {
        await writer.write(data);
      } finally {
        writer.releaseLock();
      }
      this.sppTxBytes += data.length;
      this.emit("spp_packet", {
        direction: "TX",
        source: "WebSerial",
        hex: bytesToHex(data),
        utf8: safeUtf8(data),
        length: data.length,
        rx_bytes: this.sppRxBytes,
        tx_bytes: this.sppTxBytes,
      });
    }

    async disconnectSerial(silent = false, reason = "主动关闭") {
      const was = this.sppConnected;
      this.serialReading = false;
      this.sppConnected = false;
      this.sppSim = false;
      if (this.serialReader) {
        try { await this.serialReader.cancel(); } catch (_) {}
        this.serialReader = null;
      }
      if (this.serialPort) {
        const p = this.serialPort;
        this.serialPort = null;
        try { await p.close(); } catch (_) {}
      }
      if (!silent && was) {
        this.emit("spp_disconnected", { reason });
      }
    }
  }

  window.BluePulseBrowserEngine = BrowserBluetoothEngine;
})();
