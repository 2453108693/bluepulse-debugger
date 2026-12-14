(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const DEFAULT_PRESETS = [
    { id: "p1", name: "AT 握手", fmt: "utf8", lineEnding: "crlf", payload: "AT" },
    { id: "p2", name: "查询版本", fmt: "utf8", lineEnding: "crlf", payload: "AT+VER?" },
    { id: "p3", name: "PING", fmt: "utf8", lineEnding: "crlf", payload: "AT+PING" },
    { id: "p4", name: "Modbus 读寄存器", fmt: "hex", lineEnding: "none", payload: "01 03 00 00 00 02 C4 0B" },
    { id: "p5", name: "心跳帧 AA 55", fmt: "hex", lineEnding: "none", payload: "AA 55 01 00 01 55" },
  ];

  const state = {
    engineMode: "local", // "local" | "browser"
    browserEngine: null,
    mobileTab: "devices",
    mode: "ble", // "ble" | "spp"
    ws: null,
    wsConnected: false,
    shuttingDown: false,
    ble: {
      scanning: false,
      devices: new Map(),
      pinned: new Set(JSON.parse(localStorage.getItem("bluepulse_pinned_v1") || "[]")),
      selectedAdvAddr: null,
      connected: false,
      isSim: false,
      address: null,
      name: null,
      mtu: null,
      services: [],
      collapsedServices: new Set(),
      activeNotifies: new Set(),
      targetHandle: null,
      targetLabel: null,
      charValues: new Map(), // handle -> {hex, utf8, ts}
    },
    spp: {
      submode: "serial", // "serial" | "rfcomm"
      connected: false,
      mode: null,
      target: null,
      ports: [],
      classicDevices: [],
      rxBytes: 0,
      txBytes: 0,
    },
    log: {
      entries: [],
      maxEntries: 2000,
      dirFilter: "ALL",
      viewMode: "both",
      search: "",
      paused: false,
      rxBytes: 0,
      txBytes: 0,
      selectedIndex: null,
    },
    composer: {
      fmt: "hex",
      autoTimer: null,
      autoSentCount: 0,
      presets: loadPresets(),
    },
  };

  function loadPresets() {
    try {
      const raw = localStorage.getItem("bluepulse_presets_v1");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (_) {}
    return [...DEFAULT_PRESETS];
  }

  function savePresets() {
    localStorage.setItem("bluepulse_presets_v1", JSON.stringify(state.composer.presets));
  }

  function savePinned() {
    localStorage.setItem("bluepulse_pinned_v1", JSON.stringify([...state.ble.pinned]));
  }

  let promptResolver = null;

  function openPromptModal({ title, label, defaultValue = "", quickButtons = [] }) {
    $("prompt-modal-title").textContent = title;
    $("prompt-modal-label").textContent = label;
    $("prompt-modal-input").value = defaultValue;
    const qRow = $("prompt-quick-row");
    if (quickButtons.length > 0) {
      qRow.classList.remove("hidden");
      qRow.innerHTML = quickButtons.map((b) => `<button type="button" class="btn btn-ghost btn-xs" data-qval="${escapeHtml(b.val)}">${escapeHtml(b.label)}</button>`).join("");
    } else {
      qRow.classList.add("hidden");
      qRow.innerHTML = "";
    }
    $("prompt-modal").classList.remove("hidden");
    setTimeout(() => $("prompt-modal-input").focus(), 20);
    return new Promise((resolve) => {
      promptResolver = resolve;
    });
  }

  function closePromptModal(val) {
    $("prompt-modal").classList.add("hidden");
    if (promptResolver) {
      const fn = promptResolver;
      promptResolver = null;
      fn(val);
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg, type = "info") {
    const container = $("toast-container");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  async function apiPost(url, body = {}) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  async function apiGet(url) {
    const res = await fetch(url);
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  // ---------- Payload & Checksum Utilities ----------
  function parseHexBytes(raw) {
    const cleaned = raw.replace(/0[xX]/g, "").replace(/[\s,:\-_]+/g, "");
    if (!cleaned) return { ok: false, error: "请输入内容", bytes: new Uint8Array(0) };
    const bad = cleaned.match(/[^0-9A-Fa-f]/g);
    if (bad) return { ok: false, error: `非法字符: ${[...new Set(bad)].join(" ")}`, bytes: new Uint8Array(0) };
    if (cleaned.length % 2 !== 0) return { ok: false, error: "HEX 长度必须为偶数", bytes: new Uint8Array(0) };
    const arr = new Uint8Array(cleaned.length / 2);
    for (let i = 0; i < arr.length; i++) {
      arr[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    }
    return { ok: true, error: "", bytes: arr };
  }

  function encodeUtf8Bytes(raw, lineEnding, escapeMode) {
    let text = raw;
    if (escapeMode) {
      text = text.replace(/\\([rnt\\]|x[0-9A-Fa-f]{2})/g, (m, tok) => {
        if (tok === "r") return "\r";
        if (tok === "n") return "\n";
        if (tok === "t") return "\t";
        if (tok === "\\") return "\\";
        if (tok.startsWith("x")) return String.fromCharCode(parseInt(tok.slice(1), 16));
        return m;
      });
    }
    const suffixMap = { none: "", lf: "\n", cr: "\r", crlf: "\r\n" };
    const full = text + (suffixMap[lineEnding] || "");
    if (!full.length) return { ok: false, error: "请输入内容", bytes: new Uint8Array(0) };
    return { ok: true, error: "", bytes: new TextEncoder().encode(full) };
  }

  function bytesToHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  }

  function bytesToAsciiPrintable(bytes) {
    return Array.from(bytes, (b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : ".")).join("");
  }

  function crc16Modbus(bytes) {
    let crc = 0xffff;
    for (const b of bytes) {
      crc ^= b;
      for (let i = 0; i < 8; i++) {
        crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
      }
    }
    return crc & 0xffff;
  }

  function crc16Ccitt(bytes) {
    let crc = 0xffff;
    for (const b of bytes) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) {
        crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
      }
    }
    return crc & 0xffff;
  }

  function hexStringToBytes(hexStr) {
    if (!hexStr) return new Uint8Array(0);
    const parts = hexStr.trim().split(/\s+/).filter(Boolean);
    return new Uint8Array(parts.map((p) => parseInt(p, 16)));
  }

  function formatBytesCount(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatTimestamp(tsSec) {
    const d = new Date(tsSec * 1000);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const ms = String(d.getMilliseconds()).padStart(3, "0");
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  // ---------- WebSocket Connection ----------
  function connectWs() {
    if (state.shuttingDown) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onopen = () => {
      state.wsConnected = true;
      updateTopStatus();
    };

    ws.onclose = () => {
      state.wsConnected = false;
      updateTopStatus();
      if (!state.shuttingDown) {
        setTimeout(connectWs, 1500);
      }
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        handleWsEvent(msg.event, msg.data, msg.ts || Date.now() / 1000);
      } catch (_) {}
    };
  }

  function handleWsEvent(event, data, ts) {
    switch (event) {
      case "snapshot":
        applyBleSnapshot(data.ble);
        applySppSnapshot(data.spp);
        break;
      case "ble_scan_state":
        state.ble.scanning = Boolean(data.scanning);
        renderBleScanControls();
        break;
      case "ble_devices_batch":
        for (const dev of data.devices || []) {
          state.ble.devices.set(dev.address, dev);
        }
        renderBleDeviceList();
        if (state.ble.selectedAdvAddr && state.ble.devices.has(state.ble.selectedAdvAddr)) {
          renderAdvInspector(state.ble.devices.get(state.ble.selectedAdvAddr));
        }
        break;
      case "ble_devices_cleared":
        state.ble.devices.clear();
        state.ble.selectedAdvAddr = null;
        $("ble-adv-box").classList.add("hidden");
        renderBleDeviceList();
        break;
      case "ble_connecting":
        appendSystemLog("EVT", `正在连接 BLE 设备 ${data.name || data.address}...`, ts);
        break;
      case "ble_connected":
        applyBleConnected(data);
        appendSystemLog("EVT", `BLE 已连接: ${data.name || data.address} (MTU ${data.mtu || "--"})`, ts);
        break;
      case "ble_disconnected":
        state.ble.connected = false;
        state.ble.isSim = false;
        state.ble.address = null;
        state.ble.name = null;
        state.ble.mtu = null;
        state.ble.services = [];
        state.ble.activeNotifies.clear();
        state.ble.targetHandle = null;
        state.ble.targetLabel = null;
        stopAutoSend();
        renderBleConnectedView();
        updateTopStatus();
        updateTxTargetBadge();
        appendSystemLog("EVT", `BLE 已断开 (${data.address || "--"}): ${data.reason || ""}`, ts);
        break;
      case "ble_notify_state":
        if (data.enabled) state.ble.activeNotifies.add(data.handle);
        else state.ble.activeNotifies.delete(data.handle);
        renderGattTree();
        appendSystemLog("EVT", `${data.enabled ? "已订阅" : "已取消订阅"} Handle 0x${Number(data.handle).toString(16).toUpperCase().padStart(4, "0")}`, ts);
        break;
      case "ble_packet":
        if (data.handle != null && (data.direction === "RX" || data.direction === "NOTIFY")) {
          state.ble.charValues.set(data.handle, { hex: data.hex, utf8: data.utf8, ts: data.timestamp || ts });
          updateCharPreviewDom(data.handle);
        }
        appendPacketLog(data);
        break;
      case "ble_error":
        appendSystemLog("ERR", data.message || "BLE 错误", ts);
        showToast(data.message || "BLE 错误", "err");
        break;
      case "spp_ports":
        state.spp.ports = data.ports || [];
        renderSppPorts();
        break;
      case "spp_classic_devices":
        state.spp.classicDevices = data.devices || [];
        renderClassicDevices();
        break;
      case "spp_connected":
        applySppSnapshot(data);
        appendSystemLog("EVT", `SPP 已连接: ${data.target}`, ts);
        break;
      case "spp_disconnected":
        state.spp.connected = false;
        state.spp.mode = null;
        state.spp.target = null;
        stopAutoSend();
        renderSppStatus();
        updateTopStatus();
        updateTxTargetBadge();
        appendSystemLog("EVT", `SPP 已断开: ${data.reason || ""}`, ts);
        break;
      case "spp_packet":
        if (typeof data.rx_bytes === "number") state.spp.rxBytes = data.rx_bytes;
        if (typeof data.tx_bytes === "number") state.spp.txBytes = data.tx_bytes;
        renderSppMetrics();
        appendPacketLog(data);
        break;
      case "spp_error":
        appendSystemLog("ERR", data.message || "SPP 错误", ts);
        showToast(data.message || "SPP 错误", "err");
        break;
    }
  }

  function setMobileTab(tab) {
    if (tab === "tools") {
      $("calc-modal").classList.remove("hidden");
      updateCalculator();
      return;
    }
    state.mobileTab = tab;
    $("app-shell").setAttribute("data-mobile-tab", tab);
    document.querySelectorAll(".mobile-nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mtab === tab);
    });
  }

  function applyEngineUiMode() {
    const isBrowser = state.engineMode === "browser";
    $("local-ble-controls").classList.toggle("hidden", isBrowser);
    $("webbt-panel").classList.toggle("hidden", !isBrowser);
    $("btn-ble-clear").classList.toggle("hidden", isBrowser);
    $("btn-shutdown").classList.toggle("hidden", isBrowser);
    $("btn-ble-pair").classList.toggle("hidden", isBrowser);
    $("btn-ble-unpair").classList.toggle("hidden", isBrowser);

    $("btn-spp-serial-connect").classList.toggle("hidden", isBrowser || state.spp.connected);
    $("btn-web-serial-pick").classList.toggle("hidden", !isBrowser || state.spp.connected);
    $("btn-spp-sim-inline").classList.toggle("hidden", !isBrowser || state.spp.connected);
    $("spp-mode-rfcomm").classList.toggle("hidden", isBrowser);
    $("btn-spp-refresh").classList.toggle("hidden", isBrowser);
    $("btn-classic-paired").classList.toggle("hidden", isBrowser);
    $("btn-classic-inquiry").classList.toggle("hidden", isBrowser);

    if (isBrowser && state.browserEngine) {
      const caps = state.browserEngine.getCapabilities();
      const hint = $("webbt-compat-hint");
      if (caps.hasWebBluetooth) {
        hint.className = "compat-banner ok";
        hint.textContent = "✓ Web Bluetooth 就绪：可直接调用本机 / 安卓手机蓝牙连接 BLE 设备。";
      } else if (!caps.isSecureContext) {
        hint.className = "compat-banner warn";
        hint.textContent = "⚠ 当前处于非 HTTPS 网页，浏览器已禁用 Web Bluetooth。请用 HTTPS 打开本页，或使用「模拟 BLE」。";
      } else {
        hint.className = "compat-banner warn";
        hint.textContent = "⚠ 当前浏览器不支持 Web Bluetooth（安卓/电脑请用 Chrome 或 Edge；iOS Safari 仅支持「模拟 BLE」或局域网遥控）。";
      }

      $("spp-port-list").innerHTML = caps.hasWebSerial
        ? `<div class="muted" style="padding:10px;line-height:1.5;">网页版支持通过 <strong>Web Serial API</strong> 打开系统中的蓝牙虚拟串口（如 COM8/COM9），请在右侧点击「选择串口 (Web Serial)」。</div>`
        : `<div class="muted" style="padding:10px;line-height:1.5;">当前浏览器不支持 Web Serial API（桌面 Chrome/Edge 支持；手机端请切换到 BLE 模式或点击「模拟 SPP」）。</div>`;
      $("spp-classic-list").innerHTML = `<div class="muted" style="padding:10px;line-height:1.5;">在线网页版无法直接发起原生 RFCOMM Socket；如需直连经典蓝牙 MAC，请在 Windows 本地运行 BluePulse 桌面版。</div>`;
    }
    updateTopStatus();
  }

  // ---------- Mode Switching & Header ----------
  function setMode(mode) {
    state.mode = mode;
    $("tab-ble").classList.toggle("active", mode === "ble");
    $("tab-spp").classList.toggle("active", mode === "spp");
    $("tab-ble").setAttribute("aria-selected", String(mode === "ble"));
    $("tab-spp").setAttribute("aria-selected", String(mode === "spp"));

    $("left-ble").classList.toggle("active", mode === "ble");
    $("left-spp").classList.toggle("active", mode === "spp");
    $("center-ble").classList.toggle("active", mode === "ble");
    $("center-spp").classList.toggle("active", mode === "spp");

    $("ble-write-mode").classList.toggle("hidden", mode !== "ble");
    updateTxTargetBadge();

    if (mode === "spp" && state.engineMode === "local") {
      refreshSppPorts();
      if (state.spp.classicDevices.length === 0) {
        discoverClassic(false);
      }
    }
  }

  function updateTopStatus() {
    const wsBadge = $("ws-badge");
    const wsText = $("ws-status-text");
    if (state.engineMode === "browser") {
      const hasBt = Boolean(navigator.bluetooth);
      wsBadge.className = hasBt ? "status-pill status-ok" : "status-pill status-warn";
      wsText.textContent = hasBt ? "网页直连 (WebBT)" : "纯网页模式";
    } else if (state.wsConnected) {
      wsBadge.className = "status-pill status-ok";
      wsText.textContent = "引擎在线";
    } else {
      wsBadge.className = "status-pill status-warn";
      wsText.textContent = "重连中...";
    }

    const connBadge = $("conn-badge");
    const connText = $("conn-status-text");
    const parts = [];
    if (state.ble.connected) parts.push(`BLE: ${state.ble.name || state.ble.address}`);
    if (state.spp.connected) parts.push(`SPP: ${state.spp.target}`);
    if (parts.length > 0) {
      connBadge.className = "status-pill status-ok";
      connText.textContent = parts.join(" | ");
    } else {
      connBadge.className = "status-pill status-idle";
      connText.textContent = "未连接设备";
    }
  }

  // ---------- BLE Rendering & Actions ----------
  function applyBleSnapshot(ble) {
    if (!ble) return;
    state.ble.scanning = Boolean(ble.scanning);
    state.ble.devices.clear();
    for (const d of ble.devices || []) {
      state.ble.devices.set(d.address, d);
    }
    renderBleScanControls();
    renderBleDeviceList();
    if (ble.connected) {
      applyBleConnected(ble);
    } else {
      state.ble.connected = false;
      renderBleConnectedView();
    }
    updateTopStatus();
  }

  function applyBleConnected(data) {
    state.ble.connected = Boolean(data.connected);
    state.ble.isSim = Boolean(data.is_sim);
    state.ble.address = data.address;
    state.ble.name = data.name;
    state.ble.mtu = data.mtu;
    state.ble.services = data.services || [];
    state.ble.activeNotifies = new Set(data.active_notifies || []);
    state.ble.charValues.clear();
    pickDefaultTargetChar();
    renderBleConnectedView();
    updateTopStatus();
    updateTxTargetBadge();
    if (window.innerWidth <= 768 && state.ble.connected) {
      setMobileTab("gatt");
    }
  }

  function pickDefaultTargetChar() {
    let fallback = null;
    for (const svc of state.ble.services) {
      for (const ch of svc.characteristics) {
        const props = ch.properties || [];
        if (props.includes("write") || props.includes("write-without-response")) {
          const u = ch.uuid.toLowerCase();
          if (u.startsWith("6e400002") || u.includes("ffe1")) {
            state.ble.targetHandle = ch.handle;
            state.ble.targetLabel = `${ch.label} (0x${ch.handle.toString(16).toUpperCase().padStart(4, "0")})`;
            return;
          }
          if (!fallback) fallback = ch;
        }
      }
    }
    if (fallback) {
      state.ble.targetHandle = fallback.handle;
      state.ble.targetLabel = `${fallback.label} (0x${fallback.handle.toString(16).toUpperCase().padStart(4, "0")})`;
    } else {
      state.ble.targetHandle = null;
      state.ble.targetLabel = null;
    }
  }

  function renderBleScanControls() {
    const btn = $("btn-ble-scan");
    const ind = $("ble-scan-indicator");
    if (state.ble.scanning) {
      btn.textContent = "停止扫描";
      btn.className = "btn btn-danger flex-1";
      ind.textContent = "扫描中...";
      ind.style.color = "var(--accent-ble)";
    } else {
      btn.textContent = "开始扫描";
      btn.className = "btn btn-primary flex-1";
      ind.textContent = "已停止";
      ind.style.color = "";
    }
  }

  function rssiClass(rssi) {
    if (rssi == null) return "rssi-weak";
    if (rssi >= -65) return "rssi-good";
    if (rssi >= -82) return "rssi-mid";
    return "rssi-weak";
  }

  function rssiBars(rssi) {
    if (rssi == null) return 0;
    if (rssi >= -55) return 4;
    if (rssi >= -68) return 3;
    if (rssi >= -82) return 2;
    return 1;
  }

  function renderBleDeviceList() {
    const query = $("ble-filter-text").value.trim().toLowerCase();
    const hideUnnamed = $("ble-hide-unnamed").checked;
    const minRssi = Number($("ble-rssi-min").value);
    $("ble-rssi-val").textContent = String(minRssi);

    let items = Array.from(state.ble.devices.values()).filter((d) => {
      if (hideUnnamed && !d.name) return false;
      if (d.rssi != null && d.rssi < minRssi) return false;
      if (query) {
        const hay = [
          d.name || "",
          d.address || "",
          ...(d.service_uuids || []).map((s) => `${s.uuid} ${s.label}`),
          ...(d.manufacturer_data || []).map((m) => m.company_name || ""),
        ].join(" ").toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    items.sort((a, b) => {
      const pa = state.ble.pinned.has(a.address) ? 1 : 0;
      const pb = state.ble.pinned.has(b.address) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return (b.rssi ?? -999) - (a.rssi ?? -999);
    });

    $("ble-device-count").textContent = String(items.length);
    const list = $("ble-device-list");
    if (items.length === 0) {
      list.innerHTML = `<div class="muted" style="text-align:center;padding:24px 8px;">暂无匹配 BLE 设备，请点击「开始扫描」</div>`;
      return;
    }

    const now = Date.now() / 1000;
    list.innerHTML = items.map((d) => {
      const pinned = state.ble.pinned.has(d.address);
      const selected = state.ble.selectedAdvAddr === d.address;
      const isConn = state.ble.connected && state.ble.address === d.address;
      const bars = rssiBars(d.rssi);
      const barHtml = [1, 2, 3, 4].map((i) => `<span class="${i <= bars ? "on" : ""}"></span>`).join("");
      const age = Math.max(0, Math.round(now - (d.last_seen || now)));
      const mfgTag = (d.manufacturer_data && d.manufacturer_data[0]) ? d.manufacturer_data[0].company_name : "";
      return `
        <div class="device-card ${selected ? "selected" : ""}" data-addr="${escapeHtml(d.address)}">
          <div class="device-card-top">
            <span class="device-name ${d.name ? "" : "unnamed"}">${escapeHtml(d.name || "(未命名设备)")}</span>
            <span class="rssi-pill ${rssiClass(d.rssi)}">
              <span class="signal-bars">${barHtml}</span>
              <span class="mono">${d.rssi != null ? `${d.rssi}` : "--"}</span>
            </span>
          </div>
          <div class="device-card-mid mono">
            <span>${escapeHtml(d.address)}</span>
            <span>${age}s前 · #${d.adv_count || 1}</span>
          </div>
          <div class="device-card-bot">
            <span class="muted" style="font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
              ${escapeHtml(mfgTag || (d.connectable === false ? "不可连接广播" : "可连接"))}
            </span>
            <div style="display:flex;gap:4px;">
              <button class="btn btn-ghost btn-xs btn-pin" data-addr="${escapeHtml(d.address)}" title="置顶">${pinned ? "★" : "☆"}</button>
              <button class="btn ${isConn ? "btn-danger" : "btn-primary"} btn-xs btn-dev-conn" data-addr="${escapeHtml(d.address)}">${isConn ? "断开" : "连接"}</button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  }

  function renderAdvInspector(dev) {
    const box = $("ble-adv-box");
    const content = $("ble-adv-content");
    if (!dev) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");

    const lines = [];
    lines.push(`<div class="adv-kv"><strong>名称 / MAC:</strong> <span class="mono">${escapeHtml(dev.name || "(无)")} · ${escapeHtml(dev.address)}</span></div>`);
    if (dev.tx_power != null) {
      lines.push(`<div class="adv-kv"><strong>TX Power:</strong> <span class="mono">${dev.tx_power} dBm</span></div>`);
    }
    if (dev.manufacturer_data && dev.manufacturer_data.length) {
      for (const m of dev.manufacturer_data) {
        lines.push(`<div class="adv-kv"><strong>厂商 (${escapeHtml(m.company_name)} ${escapeHtml(m.company_id)}):</strong> <span class="mono">${escapeHtml(m.hex)}</span></div>`);
      }
    }
    if (dev.service_uuids && dev.service_uuids.length) {
      const svcs = dev.service_uuids.map((s) => `${escapeHtml(s.label)} [${escapeHtml(s.uuid)}]`).join("<br/>");
      lines.push(`<div class="adv-kv"><strong>广播服务 UUID:</strong><br/><span class="mono">${svcs}</span></div>`);
    }
    if (dev.service_data && dev.service_data.length) {
      for (const sd of dev.service_data) {
        lines.push(`<div class="adv-kv"><strong>服务数据 (${escapeHtml(sd.label)}):</strong> <span class="mono">${escapeHtml(sd.hex)}</span></div>`);
      }
    }
    if (dev.rssi_history && dev.rssi_history.length > 1) {
      lines.push(`<div class="adv-kv"><strong>RSSI 轨迹:</strong> <span class="mono">${dev.rssi_history.slice(-10).join(" → ")} dBm</span></div>`);
    }
    content.innerHTML = lines.join("");
  }

  function renderBleConnectedView() {
    const empty = $("ble-empty-state");
    const view = $("ble-connected-view");
    if (!state.ble.connected) {
      empty.classList.remove("hidden");
      view.classList.add("hidden");
      return;
    }
    empty.classList.add("hidden");
    view.classList.remove("hidden");
    $("ble-conn-name").textContent = state.ble.name || "(未命名设备)";
    $("ble-conn-addr").textContent = state.ble.address || "";
    $("ble-conn-mtu").textContent = `MTU ${state.ble.mtu || "--"}`;
    $("ble-conn-service-count").textContent = `${state.ble.services.length} Services`;
    $("ble-conn-sim-tag").classList.toggle("hidden", !state.ble.isSim);
    renderGattTree();
  }

  function renderGattTree() {
    const tree = $("gatt-tree");
    const filter = $("gatt-filter").value.trim().toLowerCase();
    const services = state.ble.services || [];

    const html = services.map((svc) => {
      const svcMatches = !filter || `${svc.uuid} ${svc.label}`.toLowerCase().includes(filter);
      const chars = (svc.characteristics || []).filter((ch) => {
        if (svcMatches) return true;
        return `${ch.uuid} ${ch.label}`.toLowerCase().includes(filter);
      });
      if (!svcMatches && chars.length === 0) return "";

      const collapsed = state.ble.collapsedServices.has(svc.handle);
      const charsHtml = chars.map((ch) => {
        const props = ch.properties || [];
        const canRead = props.includes("read");
        const canWrite = props.includes("write") || props.includes("write-without-response");
        const canNotify = props.includes("notify") || props.includes("indicate");
        const isNotifying = state.ble.activeNotifies.has(ch.handle);
        const isTarget = state.ble.targetHandle === ch.handle;
        const hexHandle = `0x${ch.handle.toString(16).toUpperCase().padStart(4, "0")}`;

        const propBadges = props.map((p) => {
          let cls = "badge";
          if (p === "read") cls += " badge-read";
          else if (p.startsWith("write")) cls += " badge-write";
          else if (p === "notify" || p === "indicate") cls += " badge-notify";
          return `<span class="${cls}">${escapeHtml(p.toUpperCase())}</span>`;
        }).join("");

        const cachedVal = state.ble.charValues.get(ch.handle);
        const previewHtml = cachedVal
          ? `<div class="char-value-preview mono" data-char-preview="${ch.handle}"><strong>HEX:</strong> ${escapeHtml(cachedVal.hex || "(空)")}<br/><strong>UTF-8:</strong> ${escapeHtml(cachedVal.utf8 || "")}</div>`
          : `<div class="char-value-preview mono hidden" data-char-preview="${ch.handle}"></div>`;

        const descsHtml = (ch.descriptors || []).length
          ? `<div class="desc-list">${ch.descriptors.map((d) => `
              <div class="desc-row">
                <span class="mono">Desc: ${escapeHtml(d.label)} (0x${d.handle.toString(16).toUpperCase().padStart(4, "0")})</span>
                <div style="display:flex;gap:4px;align-items:center;">
                  <button class="btn btn-ghost btn-xs btn-desc-read" data-handle="${d.handle}">读取</button>
                  <button class="btn btn-ghost btn-xs btn-desc-write" data-handle="${d.handle}" title="按 HEX 写入描述符">写HEX</button>
                </div>
              </div>
            `).join("")}</div>`
          : "";

        return `
          <div class="char-card ${isTarget ? "target-active" : ""}" data-char-handle="${ch.handle}">
            <div class="char-top">
              <div>
                <div class="char-title">${escapeHtml(ch.label)} <span class="muted mono">(${hexHandle})</span></div>
                <div class="char-uuid mono">${escapeHtml(ch.uuid)}</div>
              </div>
              ${ch.max_write_without_response_size ? `<span class="badge mono" title="最大无应答写入包长">MaxWR ${ch.max_write_without_response_size}B</span>` : ""}
            </div>
            <div class="char-props">${propBadges}</div>
            <div class="char-actions">
              ${canRead ? `<button class="btn btn-secondary btn-xs btn-char-read" data-handle="${ch.handle}">读取 Read</button>` : ""}
              ${canNotify ? `<button class="btn ${isNotifying ? "btn-notify-on" : "btn-secondary"} btn-xs btn-char-notify" data-handle="${ch.handle}" data-enabled="${isNotifying}">${isNotifying ? "已订阅 (点击取消)" : "订阅 Notify"}</button>` : ""}
              ${canWrite ? `<button class="btn ${isTarget ? "btn-primary" : "btn-ghost"} btn-xs btn-char-target" data-handle="${ch.handle}" data-label="${escapeHtml(ch.label)} (${hexHandle})">${isTarget ? "✓ 当前发送目标" : "设为发送目标"}</button>` : ""}
            </div>
            ${previewHtml}
            ${descsHtml}
          </div>
        `;
      }).join("");

      return `
        <div class="gatt-service ${collapsed ? "collapsed" : ""}" data-svc-handle="${svc.handle}">
          <div class="gatt-service-head">
            <div>
              <div class="gatt-service-title">${escapeHtml(svc.label)} <span class="muted mono">(0x${svc.handle.toString(16).toUpperCase().padStart(4, "0")})</span></div>
              <div class="gatt-service-uuid mono">${escapeHtml(svc.uuid)}</div>
            </div>
            <span class="muted">${chars.length} 个特征 ${collapsed ? "▸" : "▾"}</span>
          </div>
          <div class="gatt-chars">${charsHtml}</div>
        </div>
      `;
    }).join("");

    tree.innerHTML = html || `<div class="muted" style="text-align:center;padding:24px;">无匹配的服务或特征值</div>`;
  }

  function updateCharPreviewDom(handle) {
    const el = document.querySelector(`[data-char-preview="${handle}"]`);
    const val = state.ble.charValues.get(handle);
    if (!el || !val) return;
    el.classList.remove("hidden");
    el.innerHTML = `<strong>HEX:</strong> ${escapeHtml(val.hex || "(空)")}<br/><strong>UTF-8:</strong> ${escapeHtml(val.utf8 || "")}`;
  }

  // ---------- Classic SPP Rendering & Actions ----------
  function applySppSnapshot(spp) {
    if (!spp) return;
    state.spp.connected = Boolean(spp.connected);
    state.spp.mode = spp.mode || null;
    state.spp.target = spp.target || null;
    state.spp.rxBytes = spp.rx_bytes || 0;
    state.spp.txBytes = spp.tx_bytes || 0;
    if (Array.isArray(spp.ports)) state.spp.ports = spp.ports;
    if (Array.isArray(spp.classic_devices)) state.spp.classicDevices = spp.classic_devices;
    renderSppPorts();
    renderClassicDevices();
    renderSppStatus();
    renderSppMetrics();
    updateTopStatus();
    updateTxTargetBadge();
  }

  function renderSppPorts() {
    const list = $("spp-port-list");
    const select = $("spp-port-select");
    const ports = state.spp.ports || [];

    const prevSel = select.value;
    const opts = ports.map((p) => `<option value="${escapeHtml(p.device)}">${escapeHtml(p.device)} ${p.is_bluetooth ? "[蓝牙]" : ""} - ${escapeHtml(p.description)}</option>`);
    opts.push(`<option value="SIM_SPP">SIM_SPP [虚拟测试串口]</option>`);
    select.innerHTML = opts.join("");
    if (prevSel && Array.from(select.options).some((o) => o.value === prevSel)) {
      select.value = prevSel;
    }

    if (ports.length === 0) {
      list.innerHTML = `<div class="muted" style="padding:10px;text-align:center;">未检测到物理或蓝牙虚拟串口，可使用「模拟 SPP」测试</div>`;
      return;
    }
    list.innerHTML = ports.map((p) => `
      <div class="device-card spp-port-item" data-port="${escapeHtml(p.device)}">
        <div class="device-card-top">
          <span class="device-name mono">${escapeHtml(p.device)}</span>
          ${p.is_bluetooth ? `<span class="badge badge-info">蓝牙串口</span>` : `<span class="badge">串口</span>`}
        </div>
        <div class="device-card-mid">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(p.description)}</span>
        </div>
        ${p.bluetooth_mac ? `<div class="device-card-bot mono muted">MAC: ${escapeHtml(p.bluetooth_mac)}</div>` : ""}
      </div>
    `).join("");
  }

  function renderClassicDevices() {
    const list = $("spp-classic-list");
    const devs = state.spp.classicDevices || [];
    if (devs.length === 0) {
      list.innerHTML = `<div class="muted" style="padding:12px;text-align:center;">点击「已配对」或「扫描附近」发现经典蓝牙设备</div>`;
      return;
    }
    list.innerHTML = devs.map((d) => `
      <div class="device-card">
        <div class="device-card-top">
          <span class="device-name">${escapeHtml(d.name)}</span>
          ${d.connected ? `<span class="badge badge-notify">已连接</span>` : d.authenticated ? `<span class="badge badge-info">已配对</span>` : `<span class="badge">未配对</span>`}
        </div>
        <div class="device-card-mid mono">
          <span>${escapeHtml(d.address)}</span>
          <span>${escapeHtml(d.device_class || "")}</span>
        </div>
        <div class="device-card-bot">
          <span class="muted">RFCOMM 目标</span>
          <button class="btn btn-secondary btn-xs btn-use-rfcomm" data-mac="${escapeHtml(d.address)}">填入 RFCOMM</button>
        </div>
      </div>
    `).join("");
  }

  function renderSppStatus() {
    const conn = state.spp.connected;
    const isBrowser = state.engineMode === "browser";
    $("btn-spp-serial-connect").classList.toggle("hidden", isBrowser || conn);
    $("btn-web-serial-pick").classList.toggle("hidden", !isBrowser || conn);
    $("btn-spp-sim-inline").classList.toggle("hidden", !isBrowser || conn);
    $("btn-spp-disconnect").classList.toggle("hidden", !conn);
    $("btn-spp-rfcomm-connect").classList.toggle("hidden", conn);
    $("btn-spp-rfcomm-disconnect").classList.toggle("hidden", !conn);
    $("spp-state-label").textContent = conn ? "已连接" : "未连接";
    $("spp-state-label").style.color = conn ? "var(--green)" : "";
    $("spp-target-label").textContent = state.spp.target || "--";
  }

  function renderSppMetrics() {
    $("spp-rx-bytes").textContent = formatBytesCount(state.spp.rxBytes);
    $("spp-tx-bytes").textContent = formatBytesCount(state.spp.txBytes);
  }

  async function refreshSppPorts() {
    if (state.engineMode !== "local") return;
    try {
      const res = await apiGet("./api/spp/ports");
      state.spp.ports = res.ports || [];
      renderSppPorts();
    } catch (err) {
      showToast(err.message, "err");
    }
  }

  async function discoverClassic(inquiry) {
    if (state.engineMode !== "local") return;
    const btn = inquiry ? $("btn-classic-inquiry") : $("btn-classic-paired");
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = inquiry ? "扫描中..." : "读取中...";
    try {
      const res = await apiPost("./api/spp/discover", { inquiry });
      state.spp.classicDevices = res.devices || [];
      renderClassicDevices();
      showToast(`发现 ${state.spp.classicDevices.length} 个经典蓝牙设备`, "ok");
    } catch (err) {
      showToast(err.message, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  // ---------- Packet Log & Frame Inspector ----------
  function appendSystemLog(dir, message, ts = Date.now() / 1000) {
    pushLogEntry({
      direction: dir,
      source: "系统",
      hex: "",
      utf8: message,
      length: 0,
      timestamp: ts,
      isSystem: true,
    });
  }

  function appendPacketLog(pkt) {
    if (pkt.direction === "RX" || pkt.direction === "NOTIFY") {
      state.log.rxBytes += pkt.length || 0;
    } else if (pkt.direction === "TX") {
      state.log.txBytes += pkt.length || 0;
    }
    pushLogEntry(pkt);
  }

  function pushLogEntry(entry) {
    if (entry.timestamp == null) {
      entry.timestamp = Date.now() / 1000;
    }
    state.log.entries.push(entry);
    if (state.log.entries.length > state.log.maxEntries) {
      const drop = state.log.entries.length - state.log.maxEntries;
      state.log.entries.splice(0, drop);
      if (state.log.selectedIndex != null) {
        state.log.selectedIndex -= drop;
        if (state.log.selectedIndex < 0) state.log.selectedIndex = null;
      }
    }
    renderPacketLog();
  }

  function getFilteredLogIndices() {
    const dir = state.log.dirFilter;
    const search = state.log.search.trim().toLowerCase();
    const out = [];
    state.log.entries.forEach((e, idx) => {
      if (dir === "IN" && e.direction !== "RX" && e.direction !== "NOTIFY") return;
      if (dir === "TX" && e.direction !== "TX") return;
      if (dir === "SYS" && e.direction !== "EVT" && e.direction !== "ERR") return;
      if (search) {
        const hay = `${e.source || ""} ${e.hex || ""} ${e.utf8 || ""}`.toLowerCase();
        if (!hay.includes(search)) return;
      }
      out.push(idx);
    });
    return out;
  }

  function renderPacketLog() {
    $("stat-rx-bytes").textContent = formatBytesCount(state.log.rxBytes);
    $("stat-tx-bytes").textContent = formatBytesCount(state.log.txBytes);
    $("stat-frame-count").textContent = String(state.log.entries.length);

    const container = $("packet-log");
    const indices = getFilteredLogIndices();
    const vm = state.log.viewMode;

    if (indices.length === 0) {
      container.innerHTML = `<div class="muted" style="text-align:center;padding:28px;">暂无数据帧记录</div>`;
      return;
    }

    const html = indices.map((idx) => {
      const e = state.log.entries[idx];
      const selected = state.log.selectedIndex === idx;
      let bodyHtml = "";
      if (e.isSystem) {
        bodyHtml = `<div class="pkt-utf8">${escapeHtml(e.utf8)}</div>`;
      } else if (vm === "hex") {
        bodyHtml = `<div class="pkt-hex">${escapeHtml(e.hex || "(空)")}</div>`;
      } else if (vm === "utf8") {
        bodyHtml = `<div class="pkt-hex">${escapeHtml(e.utf8 || "")}</div>`;
      } else {
        const bytes = hexStringToBytes(e.hex);
        const ascii = bytesToAsciiPrintable(bytes);
        bodyHtml = `
          <div class="pkt-data-split">
            <div class="pkt-hex">${escapeHtml(e.hex || "(空)")}</div>
            <div class="pkt-ascii">${escapeHtml(ascii)}</div>
          </div>
        `;
      }

      return `
        <div class="pkt-row ${selected ? "selected" : ""}" data-log-idx="${idx}">
          <span class="pkt-ts">${formatTimestamp(e.timestamp)}</span>
          <span class="pkt-dir dir-${escapeHtml(e.direction)}">${escapeHtml(e.direction)}</span>
          <div class="pkt-body">
            <div class="pkt-meta">
              <span>${escapeHtml(e.source || "")}</span>
              <span>${e.isSystem ? "" : `${e.length} B`}</span>
            </div>
            ${bodyHtml}
          </div>
        </div>
      `;
    }).join("");

    container.innerHTML = html;
    if (!state.log.paused) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function renderFrameInspector() {
    const idx = state.log.selectedIndex;
    const panel = $("frame-inspector");
    if (idx == null || !state.log.entries[idx] || state.log.entries[idx].isSystem) {
      panel.classList.add("hidden");
      return;
    }
    const entry = state.log.entries[idx];
    const bytes = hexStringToBytes(entry.hex);
    if (bytes.length === 0) {
      panel.classList.add("hidden");
      return;
    }

    panel.classList.remove("hidden");
    $("inspector-meta").textContent = `${entry.direction} · ${bytes.length} Bytes`;
    let offset = Math.max(0, Math.min(bytes.length - 1, Number($("inspector-offset").value) || 0));
    $("inspector-offset").max = String(Math.max(0, bytes.length - 1));
    $("inspector-offset").value = String(offset);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rem = bytes.length - offset;
    const cells = [];

    const u8 = bytes[offset];
    const i8 = view.getInt8(offset);
    cells.push(["Uint8 / Int8", `${u8} / ${i8}`]);
    cells.push(["Binary", u8.toString(2).padStart(8, "0")]);

    if (rem >= 2) {
      cells.push(["Uint16 LE / BE", `${view.getUint16(offset, true)} / ${view.getUint16(offset, false)}`]);
      cells.push(["Int16 LE / BE", `${view.getInt16(offset, true)} / ${view.getInt16(offset, false)}`]);
    }
    if (rem >= 4) {
      cells.push(["Uint32 LE / BE", `${view.getUint32(offset, true)} / ${view.getUint32(offset, false)}`]);
      cells.push(["Int32 LE / BE", `${view.getInt32(offset, true)} / ${view.getInt32(offset, false)}`]);
      cells.push(["Float32 LE", view.getFloat32(offset, true).toPrecision(6)]);
      cells.push(["Float32 BE", view.getFloat32(offset, false).toPrecision(6)]);
    }

    const sum8 = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
    const xor8 = bytes.reduce((acc, b) => acc ^ b, 0);
    const modbus = crc16Modbus(bytes);
    cells.push(["Sum8 / XOR8", `0x${sum8.toString(16).toUpperCase().padStart(2, "0")} / 0x${xor8.toString(16).toUpperCase().padStart(2, "0")}`]);
    cells.push(["CRC16-Modbus", `0x${(modbus & 0xff).toString(16).toUpperCase().padStart(2, "0")} 0x${((modbus >> 8) & 0xff).toString(16).toUpperCase().padStart(2, "0")}`]);
    cells.push(["UTF-8", entry.utf8 || ""]);

    $("inspector-grid").innerHTML = cells.map(([k, v]) => `
      <div class="insp-cell"><span class="insp-k">${escapeHtml(k)}</span><span class="insp-v">${escapeHtml(v)}</span></div>
    `).join("");
  }

  // ---------- TX Composer & Auto-Send ----------
  function updateTxTargetBadge() {
    const badge = $("tx-target-badge");
    if (state.mode === "ble") {
      if (!state.ble.connected) {
        badge.textContent = "发送目标: 未连接 BLE 设备";
      } else if (state.ble.targetHandle != null) {
        badge.textContent = `BLE 目标: ${state.ble.targetLabel}`;
      } else {
        badge.textContent = "BLE 目标: 请在 GATT 树中选择可写特征值";
      }
    } else {
      badge.textContent = state.spp.connected
        ? `SPP 目标: ${state.spp.target}`
        : "发送目标: 未打开蓝牙串口 / RFCOMM";
    }
  }

  function validateComposer() {
    const raw = $("tx-input").value;
    const msgEl = $("tx-validation");
    if (!raw.trim() && state.composer.fmt === "hex") {
      msgEl.className = "validation-msg";
      msgEl.textContent = "等待输入";
      return null;
    }
    const res = state.composer.fmt === "hex"
      ? parseHexBytes(raw)
      : encodeUtf8Bytes(raw, $("utf8-line-ending").value, $("utf8-escape").checked);
    if (!res.ok) {
      msgEl.className = "validation-msg err";
      msgEl.textContent = res.error;
      return null;
    }
    msgEl.className = "validation-msg ok";
    msgEl.textContent = `有效: ${res.bytes.length} Bytes`;
    return res;
  }

  function setComposerFormat(fmt) {
    state.composer.fmt = fmt;
    $("fmt-hex").classList.toggle("active", fmt === "hex");
    $("fmt-utf8").classList.toggle("active", fmt === "utf8");
    $("utf8-line-ending").classList.toggle("hidden", fmt !== "utf8");
    $("utf8-escape-wrap").classList.toggle("hidden", fmt !== "utf8");
    $("btn-append-crc16").classList.toggle("hidden", fmt !== "hex");
    $("tx-input").placeholder = fmt === "hex"
      ? "输入 HEX (如 AA 55 01 02 或 01 03 00 00 00 02 C4 0B)，按 Ctrl+Enter 发送"
      : "输入 UTF-8 文本 (如 AT+VER?)，支持 \\r \\n \\xHH 转义，按 Ctrl+Enter 发送";
    validateComposer();
  }

  async function sendPayload(override = null) {
    const fmt = override ? override.fmt : state.composer.fmt;
    const payload = override ? override.payload : $("tx-input").value;
    const lineEnding = override ? (override.lineEnding || "none") : $("utf8-line-ending").value;
    const escapeMode = override ? true : $("utf8-escape").checked;

    if (state.engineMode === "browser") {
      const parsed = fmt === "hex"
        ? parseHexBytes(payload)
        : encodeUtf8Bytes(payload, lineEnding, escapeMode);
      if (!parsed.ok) throw new Error(parsed.error);
      if (state.mode === "ble") {
        if (!state.ble.connected) throw new Error("请先连接 BLE 设备");
        if (state.ble.targetHandle == null) throw new Error("请先在 GATT 列表中选择一个可写特征值");
        await state.browserEngine.writeChar(state.ble.targetHandle, parsed.bytes, $("ble-write-mode").value);
      } else {
        if (!state.spp.connected) throw new Error("请先打开串口连接");
        await state.browserEngine.writeSerial(parsed.bytes);
      }
      return;
    }

    if (state.mode === "ble") {
      if (!state.ble.connected) throw new Error("请先连接 BLE 设备");
      if (state.ble.targetHandle == null) throw new Error("请先在 GATT 列表中选择一个可写特征值");
      await apiPost("./api/ble/char/write", {
        handle: state.ble.targetHandle,
        payload,
        format: fmt,
        line_ending: lineEnding,
        escape: escapeMode,
        response_mode: $("ble-write-mode").value,
      });
    } else {
      if (!state.spp.connected) throw new Error("请先打开蓝牙串口或 RFCOMM 连接");
      await apiPost("./api/spp/write", {
        payload,
        format: fmt,
        line_ending: lineEnding,
        escape: escapeMode,
      });
    }
  }

  function stopAutoSend() {
    if (state.composer.autoTimer) {
      clearInterval(state.composer.autoTimer);
      state.composer.autoTimer = null;
    }
    $("autosend-toggle").checked = false;
  }

  function toggleAutoSend(enabled) {
    if (!enabled) {
      stopAutoSend();
      return;
    }
    const check = validateComposer();
    if (!check) {
      $("autosend-toggle").checked = false;
      showToast("请先输入有效发送数据再启动定时发送", "err");
      return;
    }
    const interval = Math.max(50, Math.min(60000, Number($("autosend-interval").value) || 1000));
    $("autosend-interval").value = String(interval);
    state.composer.autoSentCount = 0;
    $("autosend-count").textContent = "已发 0 次";
    state.composer.autoTimer = setInterval(async () => {
      try {
        await sendPayload();
        state.composer.autoSentCount += 1;
        $("autosend-count").textContent = `已发 ${state.composer.autoSentCount} 次`;
      } catch (err) {
        stopAutoSend();
        showToast(`定时发送已停止: ${err.message}`, "err");
      }
    }, interval);
  }

  function renderPresets() {
    const bar = $("preset-bar");
    bar.innerHTML = state.composer.presets.map((p) => `
      <div class="preset-chip" title="${escapeHtml(p.fmt.toUpperCase())}: ${escapeHtml(p.payload)}">
        <button class="preset-send" data-preset-id="${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>
        <button class="preset-del" data-del-id="${escapeHtml(p.id)}" title="删除">✕</button>
      </div>
    `).join("");
  }

  // ---------- Checksum Calculator Modal ----------
  function updateCalculator() {
    const fmt = $("calc-fmt").value;
    const raw = $("calc-input").value;
    const parsed = fmt === "hex" ? parseHexBytes(raw) : encodeUtf8Bytes(raw, "none", true);
    const box = $("calc-results");
    if (!parsed.ok) {
      box.innerHTML = `<span style="color:var(--red)">${escapeHtml(parsed.error)}</span>`;
      return;
    }
    const b = parsed.bytes;
    const hex = bytesToHex(b);
    const sum8 = b.reduce((a, x) => (a + x) & 0xff, 0);
    const xor8 = b.reduce((a, x) => a ^ x, 0);
    const mCrc = crc16Modbus(b);
    const mLo = (mCrc & 0xff).toString(16).toUpperCase().padStart(2, "0");
    const mHi = ((mCrc >> 8) & 0xff).toString(16).toUpperCase().padStart(2, "0");
    const ccitt = crc16Ccitt(b);
    const b64 = btoa(String.fromCharCode(...b));
    box.innerHTML = `
      <div><strong>字节长度:</strong> ${b.length} Bytes</div>
      <div><strong>HEX:</strong> ${escapeHtml(hex)}</div>
      <div><strong>UTF-8 / ASCII:</strong> ${escapeHtml(bytesToAsciiPrintable(b))}</div>
      <div><strong>Sum-8 / XOR-8:</strong> 0x${sum8.toString(16).toUpperCase().padStart(2, "0")} / 0x${xor8.toString(16).toUpperCase().padStart(2, "0")}</div>
      <div><strong>CRC-16/Modbus (LE 低字节在前):</strong> ${mLo} ${mHi} (完整帧: ${escapeHtml(hex)} ${mLo} ${mHi})</div>
      <div><strong>CRC-16/CCITT-FALSE:</strong> 0x${ccitt.toString(16).toUpperCase().padStart(4, "0")}</div>
      <div><strong>Base64:</strong> ${escapeHtml(b64)}</div>
    `;
  }

  // ---------- Export Logs ----------
  function exportLog(kind) {
    const entries = state.log.entries;
    if (entries.length === 0) {
      showToast("暂无日志可导出", "err");
      return;
    }
    let content = "";
    let mime = "text/plain;charset=utf-8";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `bluepulse-log-${stamp}.${kind}`;

    if (kind === "json") {
      content = JSON.stringify(entries, null, 2);
      mime = "application/json;charset=utf-8";
    } else if (kind === "csv") {
      const rows = ["timestamp,direction,source,length,hex,utf8"];
      for (const e of entries) {
        const cols = [
          formatTimestamp(e.timestamp),
          e.direction,
          e.source || "",
          e.length || 0,
          e.hex || "",
          (e.utf8 || "").replace(/\r?\n/g, "\\n"),
        ].map((v) => `"${String(v).replace(/"/g, '""')}"`);
        rows.push(cols.join(","));
      }
      content = "\uFEFF" + rows.join("\n");
      mime = "text/csv;charset=utf-8";
    } else {
      content = entries.map((e) => {
        const ts = formatTimestamp(e.timestamp);
        if (e.isSystem) return `[${ts}] [${e.direction}] ${e.utf8}`;
        return `[${ts}] [${e.direction}] (${e.source}, ${e.length}B) HEX: ${e.hex} | TEXT: ${JSON.stringify(e.utf8)}`;
      }).join("\n");
    }

    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${filename}`, "ok");
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    // Mode switch
    $("tab-ble").addEventListener("click", () => setMode("ble"));
    $("tab-spp").addEventListener("click", () => setMode("spp"));

    // Theme toggle
    const savedTheme = localStorage.getItem("bluepulse_theme") || "dark";
    document.documentElement.setAttribute("data-theme", savedTheme);
    $("btn-theme").textContent = savedTheme === "dark" ? "浅色模式" : "深色模式";
    $("btn-theme").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      const next = cur === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("bluepulse_theme", next);
      $("btn-theme").textContent = next === "dark" ? "浅色模式" : "深色模式";
    });

    // Mobile bottom tabs
    document.querySelectorAll(".mobile-nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => setMobileTab(btn.dataset.mtab));
    });

    // Mobile / Online QR Modal
    const closeMobileModal = () => $("mobile-modal").classList.add("hidden");
    $("btn-close-mobile-modal").addEventListener("click", closeMobileModal);
    $("btn-mobile-modal-done").addEventListener("click", closeMobileModal);
    $("btn-mobile-qr").addEventListener("click", async () => {
      $("mobile-modal").classList.remove("hidden");
      const body = $("mobile-modal-body");
      if (state.engineMode === "local") {
        body.innerHTML = `<div class="muted">正在开启局域网手机访问端口并生成二维码...</div>`;
        try {
          const info = await apiPost("./api/mobile/enable");
          const cards = (info.targets || []).map((t) => `
            <div class="qr-card">
              <strong>${escapeHtml(t.title)}</strong>
              <div class="qr-svg-wrap">${t.qr_svg}</div>
              <div class="qr-url mono">${escapeHtml(t.url)}</div>
              <span class="muted" style="font-size:11px;">${escapeHtml(t.desc)}</span>
              <button type="button" class="btn btn-ghost btn-xs btn-copy-url" data-url="${escapeHtml(t.url)}">复制链接</button>
            </div>
          `).join("");
          body.innerHTML = `
            <div class="qr-grid">${cards}</div>
            <div class="webbt-tips">
              <strong>使用提示</strong>
              <ul>
                <li>请确保手机与电脑连接在同一 Wi-Fi 下。</li>
                <li>首次打开 <code>https://</code> 局域网地址时，手机浏览器会提示自签名证书，点击「高级 → 继续前往」后即可开启手机端 <strong>Web Bluetooth</strong>！</li>
                <li>若手机无法打开，请在 Windows 防火墙允许 BluePulse 访问专用网络。</li>
              </ul>
            </div>
          `;
          body.querySelectorAll(".btn-copy-url").forEach((b) => {
            b.addEventListener("click", () => {
              navigator.clipboard?.writeText(b.dataset.url);
              showToast("已复制链接", "ok");
            });
          });
        } catch (err) {
          body.innerHTML = `<div style="color:var(--red)">开启手机访问失败: ${escapeHtml(err.message)}</div>`;
        }
      } else {
        body.innerHTML = `
          <div class="webbt-tips">
            <strong>在线网页版 / 手机 PWA 使用指南</strong>
            <ul>
              <li><strong>安卓手机 (Chrome / Edge)</strong>：直接点击「选择并连接 BLE 设备」，即可调用手机自身蓝牙调试低功耗设备；点击浏览器菜单「添加到主屏幕」可安装为独立 PWA 应用。</li>
              <li><strong>电脑浏览器 (Chrome / Edge)</strong>：同时支持 <strong>Web Bluetooth (BLE)</strong> 与 <strong>Web Serial (蓝牙虚拟串口 COM)</strong>。</li>
              <li><strong>iOS Safari</strong>：受限于苹果系统浏览器权限，可使用内置「模拟 BLE / 模拟 SPP」测试，或在电脑运行桌面版后用手机局域网扫码遥控电脑蓝牙。</li>
            </ul>
          </div>
        `;
      }
    });

    // Shutdown (two-step click confirmation, no native blocking dialog)
    let shutdownArmed = false;
    let shutdownTimer = null;
    $("btn-shutdown").addEventListener("click", async () => {
      if (!shutdownArmed) {
        shutdownArmed = true;
        $("btn-shutdown").textContent = "确认关闭?";
        shutdownTimer = setTimeout(() => {
          shutdownArmed = false;
          $("btn-shutdown").textContent = "关闭服务";
        }, 3500);
        return;
      }
      clearTimeout(shutdownTimer);
      state.shuttingDown = true;
      try {
        await apiPost("./api/shutdown");
        showToast("服务已关闭，可以关闭窗口", "ok");
      } catch (_) {}
    });

    // BLE Scan & Sim
    $("btn-ble-scan").addEventListener("click", async () => {
      try {
        if (state.ble.scanning) {
          await apiPost("./api/ble/scan/stop");
        } else {
          const duration = Number($("ble-scan-duration").value) || 0;
          await apiPost("./api/ble/scan/start", { duration, active: true });
        }
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("btn-ble-clear").addEventListener("click", () => apiPost("./api/ble/scan/clear").catch((e) => showToast(e.message, "err")));
    $("btn-ble-sim").addEventListener("click", async () => {
      try {
        if (state.engineMode === "browser") {
          await state.browserEngine.connectBle({ simulate: true });
        } else {
          await apiPost("./api/ble/connect", { simulate: true });
        }
        showToast("已连接虚拟 ESP32 BLE 演示设备", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("btn-webbt-connect").addEventListener("click", async () => {
      try {
        await state.browserEngine.connectBle({
          simulate: false,
          namePrefix: $("webbt-name-prefix").value,
          customServicesText: $("webbt-custom-uuids").value,
        });
      } catch (err) {
        if (err && err.name === "NotFoundError") return;
        showToast(err.message || String(err), "err");
      }
    });

    $("ble-filter-text").addEventListener("input", renderBleDeviceList);
    $("ble-hide-unnamed").addEventListener("change", renderBleDeviceList);
    $("ble-rssi-min").addEventListener("input", renderBleDeviceList);
    $("btn-adv-close").addEventListener("click", () => {
      state.ble.selectedAdvAddr = null;
      $("ble-adv-box").classList.add("hidden");
      renderBleDeviceList();
    });

    $("ble-device-list").addEventListener("click", async (ev) => {
      const pinBtn = ev.target.closest(".btn-pin");
      if (pinBtn) {
        ev.stopPropagation();
        const addr = pinBtn.dataset.addr;
        if (state.ble.pinned.has(addr)) state.ble.pinned.delete(addr);
        else state.ble.pinned.add(addr);
        savePinned();
        renderBleDeviceList();
        return;
      }
      const connBtn = ev.target.closest(".btn-dev-conn");
      if (connBtn) {
        ev.stopPropagation();
        const addr = connBtn.dataset.addr;
        const isConn = state.ble.connected && state.ble.address === addr;
        try {
          if (isConn) {
            await apiPost("./api/ble/disconnect");
          } else {
            connBtn.disabled = true;
            connBtn.textContent = "连接中";
            await apiPost("./api/ble/connect", {
              address: addr,
              pair: $("ble-pair-on-connect").checked,
            });
          }
        } catch (err) {
          showToast(err.message, "err");
        } finally {
          renderBleDeviceList();
        }
        return;
      }
      const card = ev.target.closest(".device-card");
      if (card) {
        state.ble.selectedAdvAddr = card.dataset.addr;
        renderBleDeviceList();
        renderAdvInspector(state.ble.devices.get(card.dataset.addr));
      }
    });

    $("btn-ble-manual-connect").addEventListener("click", async () => {
      const addr = $("ble-manual-mac").value.trim();
      if (!addr) return showToast("请输入蓝牙 MAC 地址", "err");
      try {
        await apiPost("./api/ble/connect", {
          address: addr,
          pair: $("ble-pair-on-connect").checked,
        });
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("btn-ble-disconnect").addEventListener("click", () => {
      if (state.engineMode === "browser") {
        state.browserEngine.disconnectBle(false).catch((e) => showToast(e.message, "err"));
      } else {
        apiPost("./api/ble/disconnect").catch((e) => showToast(e.message, "err"));
      }
    });
    $("btn-ble-pair").addEventListener("click", async () => {
      try {
        const res = await apiPost("./api/ble/pair", { pair: true });
        showToast(res.message || "配对操作已完成", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });
    $("btn-ble-unpair").addEventListener("click", async () => {
      try {
        const res = await apiPost("./api/ble/pair", { pair: false });
        showToast(res.message || "解绑操作已完成", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    // GATT Tree interactions
    $("gatt-filter").addEventListener("input", renderGattTree);
    $("btn-gatt-expand-all").addEventListener("click", () => {
      state.ble.collapsedServices.clear();
      renderGattTree();
    });
    $("btn-gatt-collapse-all").addEventListener("click", () => {
      for (const s of state.ble.services) state.ble.collapsedServices.add(s.handle);
      renderGattTree();
    });

    $("gatt-tree").addEventListener("click", async (ev) => {
      const readBtn = ev.target.closest(".btn-char-read");
      if (readBtn) {
        try {
          const handle = Number(readBtn.dataset.handle);
          if (state.engineMode === "browser") await state.browserEngine.readChar(handle);
          else await apiPost("./api/ble/char/read", { handle });
        } catch (err) {
          showToast(err.message, "err");
        }
        return;
      }

      const notifyBtn = ev.target.closest(".btn-char-notify");
      if (notifyBtn) {
        const handle = Number(notifyBtn.dataset.handle);
        const currentlyOn = notifyBtn.dataset.enabled === "true";
        try {
          if (state.engineMode === "browser") await state.browserEngine.toggleNotify(handle, !currentlyOn);
          else await apiPost("./api/ble/char/notify", { handle, enable: !currentlyOn });
        } catch (err) {
          showToast(err.message, "err");
        }
        return;
      }

      const targetBtn = ev.target.closest(".btn-char-target");
      if (targetBtn) {
        state.ble.targetHandle = Number(targetBtn.dataset.handle);
        state.ble.targetLabel = targetBtn.dataset.label;
        renderGattTree();
        updateTxTargetBadge();
        if (window.innerWidth <= 768) {
          setMobileTab("console");
        }
        return;
      }

      const descReadBtn = ev.target.closest(".btn-desc-read");
      if (descReadBtn) {
        try {
          const handle = Number(descReadBtn.dataset.handle);
          if (state.engineMode === "browser") await state.browserEngine.readDescriptor(handle);
          else await apiPost("./api/ble/desc/read", { handle });
        } catch (err) {
          showToast(err.message, "err");
        }
        return;
      }

      const descWriteBtn = ev.target.closest(".btn-desc-write");
      if (descWriteBtn) {
        const hexVal = await openPromptModal({
          title: "写入描述符 (HEX)",
          label: "输入 HEX 字节（如 CCCD 开启 Notify 为 01 00）",
          defaultValue: "01 00",
          quickButtons: [
            { label: "01 00 (Notify)", val: "01 00" },
            { label: "02 00 (Indicate)", val: "02 00" },
            { label: "00 00 (关闭)", val: "00 00" },
          ],
        });
        if (hexVal == null) return;
        try {
          const handle = Number(descWriteBtn.dataset.handle);
          if (state.engineMode === "browser") {
            const parsed = parseHexBytes(hexVal);
            if (!parsed.ok) throw new Error(parsed.error);
            await state.browserEngine.writeDescriptor(handle, parsed.bytes);
          } else {
            await apiPost("./api/ble/desc/write", {
              handle,
              payload: hexVal,
              format: "hex",
            });
          }
        } catch (err) {
          showToast(err.message, "err");
        }
        return;
      }

      const svcHead = ev.target.closest(".gatt-service-head");
      if (svcHead) {
        const svcCard = svcHead.closest(".gatt-service");
        const handle = Number(svcCard.dataset.svcHandle);
        if (state.ble.collapsedServices.has(handle)) state.ble.collapsedServices.delete(handle);
        else state.ble.collapsedServices.add(handle);
        svcCard.classList.toggle("collapsed");
      }
    });

    // SPP Events
    $("btn-spp-refresh").addEventListener("click", refreshSppPorts);
    const connectSimSpp = async () => {
      try {
        if (state.engineMode === "browser") {
          await state.browserEngine.connectSerial({ simulate: true });
        } else {
          await apiPost("./api/spp/connect/serial", { port: "SIM_SPP", baudrate: 115200 });
        }
        showToast("已连接虚拟 SPP 调试串口", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    };
    $("btn-spp-sim").addEventListener("click", connectSimSpp);
    $("btn-spp-sim-inline").addEventListener("click", connectSimSpp);
    $("btn-classic-paired").addEventListener("click", () => discoverClassic(false));
    $("btn-classic-inquiry").addEventListener("click", () => discoverClassic(true));

    $("spp-mode-serial").addEventListener("click", () => {
      state.spp.submode = "serial";
      $("spp-mode-serial").classList.add("active");
      $("spp-mode-rfcomm").classList.remove("active");
      $("spp-serial-form").classList.remove("hidden");
      $("spp-rfcomm-form").classList.add("hidden");
    });
    $("spp-mode-rfcomm").addEventListener("click", () => {
      state.spp.submode = "rfcomm";
      $("spp-mode-rfcomm").classList.add("active");
      $("spp-mode-serial").classList.remove("active");
      $("spp-rfcomm-form").classList.remove("hidden");
      $("spp-serial-form").classList.add("hidden");
    });

    $("spp-port-list").addEventListener("click", (ev) => {
      const card = ev.target.closest(".spp-port-item");
      if (card) {
        $("spp-port-select").value = card.dataset.port;
        $("spp-mode-serial").click();
      }
    });

    $("spp-classic-list").addEventListener("click", (ev) => {
      const btn = ev.target.closest(".btn-use-rfcomm");
      if (btn) {
        $("spp-rfcomm-mac").value = btn.dataset.mac;
        $("spp-mode-rfcomm").click();
      }
    });

    $("btn-spp-serial-connect").addEventListener("click", async () => {
      try {
        await apiPost("./api/spp/connect/serial", {
          port: $("spp-port-select").value,
          baudrate: Number($("spp-baudrate").value),
          bytesize: Number($("spp-bytesize").value),
          parity: $("spp-parity").value,
          stopbits: Number($("spp-stopbits").value),
          dtr: $("spp-dtr").checked,
          rts: $("spp-rts").checked,
        });
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("btn-web-serial-pick").addEventListener("click", async () => {
      try {
        await state.browserEngine.connectSerial({
          simulate: false,
          baudrate: Number($("spp-baudrate").value),
          bytesize: Number($("spp-bytesize").value),
          parity: $("spp-parity").value,
          stopbits: Number($("spp-stopbits").value),
          dtr: $("spp-dtr").checked,
          rts: $("spp-rts").checked,
        });
      } catch (err) {
        if (err && err.name === "NotFoundError") return;
        showToast(err.message || String(err), "err");
      }
    });

    $("btn-spp-rfcomm-connect").addEventListener("click", async () => {
      try {
        await apiPost("./api/spp/connect/rfcomm", {
          address: $("spp-rfcomm-mac").value.trim(),
          channel: Number($("spp-rfcomm-ch").value) || 1,
        });
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    const disconnectSpp = () => {
      if (state.engineMode === "browser") {
        state.browserEngine.disconnectSerial(false).catch((e) => showToast(e.message, "err"));
      } else {
        apiPost("./api/spp/disconnect").catch((e) => showToast(e.message, "err"));
      }
    };
    $("btn-spp-disconnect").addEventListener("click", disconnectSpp);
    $("btn-spp-rfcomm-disconnect").addEventListener("click", disconnectSpp);

    const syncLines = () => {
      if (!state.spp.connected || state.spp.mode !== "serial") return;
      if (state.engineMode === "browser") {
        state.browserEngine.setSerialLines($("spp-dtr").checked, $("spp-rts").checked).catch(() => {});
      } else {
        apiPost("./api/spp/lines", { dtr: $("spp-dtr").checked, rts: $("spp-rts").checked }).catch(() => {});
      }
    };
    $("spp-dtr").addEventListener("change", syncLines);
    $("spp-rts").addEventListener("change", syncLines);

    // Log stream events
    document.querySelectorAll(".stream-filters .chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll(".stream-filters .chip").forEach((c) => c.classList.remove("active"));
        chip.classList.add("active");
        state.log.dirFilter = chip.dataset.dir;
        renderPacketLog();
      });
    });

    $("log-view-mode").addEventListener("change", () => {
      state.log.viewMode = $("log-view-mode").value;
      renderPacketLog();
    });
    $("log-search").addEventListener("input", () => {
      state.log.search = $("log-search").value;
      renderPacketLog();
    });
    $("btn-log-pause").addEventListener("click", () => {
      state.log.paused = !state.log.paused;
      $("btn-log-pause").textContent = state.log.paused ? "恢复滚动" : "暂停滚动";
    });
    $("btn-log-clear").addEventListener("click", () => {
      state.log.entries = [];
      state.log.rxBytes = 0;
      state.log.txBytes = 0;
      state.log.selectedIndex = null;
      $("frame-inspector").classList.add("hidden");
      renderPacketLog();
    });

    $("btn-log-export").addEventListener("click", (ev) => {
      ev.stopPropagation();
      $("export-menu").classList.toggle("hidden");
    });
    document.addEventListener("click", () => $("export-menu").classList.add("hidden"));
    $("export-menu").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-export]");
      if (btn) exportLog(btn.dataset.export);
    });

    $("packet-log").addEventListener("click", (ev) => {
      const row = ev.target.closest(".pkt-row");
      if (!row) return;
      state.log.selectedIndex = Number(row.dataset.logIdx);
      $("inspector-offset").value = "0";
      renderPacketLog();
      renderFrameInspector();
    });

    $("inspector-offset").addEventListener("input", renderFrameInspector);
    $("btn-inspector-close").addEventListener("click", () => {
      state.log.selectedIndex = null;
      $("frame-inspector").classList.add("hidden");
      renderPacketLog();
    });
    $("btn-copy-hex").addEventListener("click", () => {
      const e = state.log.entries[state.log.selectedIndex];
      if (e && e.hex) {
        navigator.clipboard?.writeText(e.hex);
        showToast("已复制 HEX", "ok");
      }
    });
    $("btn-copy-c").addEventListener("click", () => {
      const e = state.log.entries[state.log.selectedIndex];
      if (e && e.hex) {
        const bytes = hexStringToBytes(e.hex);
        const cArr = `{ ${Array.from(bytes, (b) => `0x${b.toString(16).toUpperCase().padStart(2, "0")}`).join(", ")} }`;
        navigator.clipboard?.writeText(cArr);
        showToast("已复制 C 数组", "ok");
      }
    });

    // TX Composer
    $("fmt-hex").addEventListener("click", () => setComposerFormat("hex"));
    $("fmt-utf8").addEventListener("click", () => setComposerFormat("utf8"));
    $("tx-input").addEventListener("input", validateComposer);
    $("utf8-line-ending").addEventListener("change", validateComposer);
    $("utf8-escape").addEventListener("change", validateComposer);

    $("btn-append-crc16").addEventListener("click", () => {
      const parsed = parseHexBytes($("tx-input").value);
      if (!parsed.ok) return showToast(parsed.error, "err");
      const crc = crc16Modbus(parsed.bytes);
      const lo = (crc & 0xff).toString(16).toUpperCase().padStart(2, "0");
      const hi = ((crc >> 8) & 0xff).toString(16).toUpperCase().padStart(2, "0");
      $("tx-input").value = `${bytesToHex(parsed.bytes)} ${lo} ${hi}`;
      validateComposer();
    });

    const triggerSend = async () => {
      const valid = validateComposer();
      if (!valid) {
        showToast("发送内容格式有误", "err");
        return;
      }
      try {
        await sendPayload();
      } catch (err) {
        showToast(err.message, "err");
      }
    };
    $("btn-send").addEventListener("click", triggerSend);
    $("tx-input").addEventListener("keydown", (ev) => {
      if (ev.ctrlKey && ev.key === "Enter") {
        ev.preventDefault();
        triggerSend();
      }
    });

    $("autosend-toggle").addEventListener("change", (ev) => toggleAutoSend(ev.target.checked));

    // Presets
    $("btn-save-preset").addEventListener("click", async () => {
      const payload = $("tx-input").value.trim();
      if (!payload) return showToast("发送框为空，无法保存", "err");
      const name = await openPromptModal({
        title: "保存快捷指令",
        label: "指令名称",
        defaultValue: payload.slice(0, 18),
      });
      if (!name || !name.trim()) return;
      state.composer.presets.push({
        id: `p_${Date.now()}`,
        name: name.trim(),
        fmt: state.composer.fmt,
        lineEnding: $("utf8-line-ending").value,
        payload,
      });
      savePresets();
      renderPresets();
      showToast("已保存到快捷指令", "ok");
    });

    // Prompt modal bindings
    $("btn-prompt-close").addEventListener("click", () => closePromptModal(null));
    $("btn-prompt-cancel").addEventListener("click", () => closePromptModal(null));
    $("btn-prompt-ok").addEventListener("click", () => closePromptModal($("prompt-modal-input").value));
    $("prompt-modal-input").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") closePromptModal($("prompt-modal-input").value);
      if (ev.key === "Escape") closePromptModal(null);
    });
    $("prompt-quick-row").addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-qval]");
      if (btn) $("prompt-modal-input").value = btn.dataset.qval;
    });

    $("preset-bar").addEventListener("click", async (ev) => {
      const delBtn = ev.target.closest(".preset-del");
      if (delBtn) {
        state.composer.presets = state.composer.presets.filter((p) => p.id !== delBtn.dataset.delId);
        savePresets();
        renderPresets();
        return;
      }
      const sendBtn = ev.target.closest(".preset-send");
      if (sendBtn) {
        const preset = state.composer.presets.find((p) => p.id === sendBtn.dataset.presetId);
        if (!preset) return;
        setComposerFormat(preset.fmt);
        if (preset.lineEnding) $("utf8-line-ending").value = preset.lineEnding;
        $("tx-input").value = preset.payload;
        validateComposer();
        try {
          await sendPayload(preset);
        } catch (err) {
          showToast(`已填入发送框（未发送: ${err.message}）`, "info");
        }
      }
    });

    // Calculator Modal
    $("btn-open-calc").addEventListener("click", () => {
      $("calc-modal").classList.remove("hidden");
      updateCalculator();
    });
    const closeCalc = () => $("calc-modal").classList.add("hidden");
    $("btn-close-calc").addEventListener("click", closeCalc);
    $("btn-calc-done").addEventListener("click", closeCalc);
    $("calc-fmt").addEventListener("change", updateCalculator);
    $("calc-input").addEventListener("input", updateCalculator);
    $("btn-calc-to-tx").addEventListener("click", () => {
      const fmt = $("calc-fmt").value;
      const parsed = fmt === "hex" ? parseHexBytes($("calc-input").value) : encodeUtf8Bytes($("calc-input").value, "none", true);
      if (!parsed.ok) return showToast(parsed.error, "err");
      const crc = crc16Modbus(parsed.bytes);
      const lo = (crc & 0xff).toString(16).toUpperCase().padStart(2, "0");
      const hi = ((crc >> 8) & 0xff).toString(16).toUpperCase().padStart(2, "0");
      setComposerFormat("hex");
      $("tx-input").value = `${bytesToHex(parsed.bytes)} ${lo} ${hi}`;
      validateComposer();
      closeCalc();
    });
  }

  async function detectLocalEngine() {
    if (location.protocol === "file:") return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    try {
      const res = await fetch("./api/state", { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) return false;
      const data = await res.json();
      return Boolean(data && data.ok === true && data.ble);
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function init() {
    state.browserEngine = new window.BluePulseBrowserEngine(handleWsEvent);
    bindEvents();
    setComposerFormat("hex");
    renderPresets();
    renderPacketLog();
    updateTxTargetBadge();

    if ("serviceWorker" in navigator && (window.isSecureContext || location.hostname === "127.0.0.1" || location.hostname === "localhost")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    const hasLocal = await detectLocalEngine();
    if (hasLocal) {
      state.engineMode = "local";
      applyEngineUiMode();
      connectWs();
      setInterval(() => {
        if (state.mode === "ble" && state.ble.devices.size > 0 && state.ble.scanning) {
          renderBleDeviceList();
        }
      }, 1000);
    } else {
      state.engineMode = "browser";
      applyEngineUiMode();
      appendSystemLog("EVT", "已就绪（在线网页版 / Web Bluetooth 模式）");
    }
  }

  init();
})();
