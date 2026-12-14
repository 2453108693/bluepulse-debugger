# BluePulse 蓝牙调试工作台 (Online Web / Mobile PWA / Windows Desktop)

一款同时支持 **在线网页版（GitHub Pages / Web Bluetooth + Web Serial + Mobile PWA）** 与 **Windows 本地桌面/EXE 版（原生 BLE GATT + 经典蓝牙 SPP 串口 + RFCOMM 直连 + 局域网扫码）** 的蓝牙调试工具。

---

## 三种使用方式

### 1. 在线网页版 & 手机版（GitHub Pages / HTTPS）
- 在 GitHub 仓库 **Settings → Pages → Build and deployment → Source** 中选择 **Deploy from a branch**，Branch 选择 **`gh-pages`**（`/ (root)`）并保存，即可通过 `https://<你的用户名>.github.io/bluepulse-debugger/` 在线使用（后续修改 `static/` 后运行 `publish_pages.bat` 即可更新线上版本）。
- 打开部署后的 GitHub Pages 网址（HTTPS），**无需安装任何软件**：
  - **安卓手机 Chrome / Edge**：通过原生 **Web Bluetooth API** 直接调用手机蓝牙扫描连接 BLE 设备、浏览 GATT Services / Characteristics / Descriptors、读写数据与订阅 Notify；支持浏览器菜单「添加到主屏幕」作为 PWA 使用。
  - **电脑 Chrome / Edge**：同时支持 **Web Bluetooth (BLE)** 与 **Web Serial (蓝牙虚拟串口 COM)**。
  - **无硬件测试 / iOS 浏览器**：内置纯前端 **模拟 BLE (ESP32 NUS)** 与 **模拟 SPP 串口**，可体验完整收发、字节解析与 CRC-16 计算。

### 2. Windows 本地桌面与便携 EXE 版（完整原生协议栈）
- 支持 Windows 原生 `bleak`（无弹窗持续 BLE 广播扫描、RSSI 追踪、厂商 Company ID 解析、Handle 精准读写、系统配对）+ `pyserial`（COM 串口）+ `AF_BLUETOOTH`（经典蓝牙 RFCOMM 直连）。
- 运行方式：
  - **绿色单文件 EXE**：直接运行 `BluePulse蓝牙调试工具.exe`（可用 `build_exe.bat` 构建）。
  - **源码启动**：
    ```bash
    pip install -r requirements.txt
    python app.py
    ```

### 3. 局域网手机扫码遥控模式
- 在本地桌面版右上角点击 **「手机版」**，或运行 `启动手机版(局域网+HTTPS).bat`（`python app.py --lan`）：
  - 自动生成本机局域网 **HTTPS** 与 **HTTP** 访问二维码；
  - 同一 Wi-Fi 下手机扫码即可在触屏移动端中使用，并可遥控电脑端 BLE 与经典蓝牙 SPP 串口。

---

## 主要功能特性

- **BLE GATT 调试**：广播报文解析、Service / Characteristic / Descriptor 树、Read / Write With Response / Write Without Response / Notify / Indicate、CCCD 读写。
- **经典蓝牙 SPP / 串口**：波特率/数据位/校验位/停止位、DTR/RTS 控制、Windows 已配对/附近经典蓝牙发现、RFCOMM Socket 直连。
- **报文控制台与字节解析器**：毫秒级时间戳、`HEX + ASCII` 分栏视图、筛选搜索、TXT/CSV/JSON 导出；点击任意报文可按 Offset 解析 `Uint8/16/32`、`Int8/16/32`、`Float32 LE/BE`、`Binary`、`Sum8/XOR8`、`CRC16-Modbus`。
- **发送区与工程工具**：HEX / UTF-8（支持 `\r \n \xHH` 转义与换行符追加）、`+ CRC16` 一键校验追加、定时循环发送、快捷指令预设、独立校验和与编解码计算器、深/浅色主题。

---

## 本地测试

```bash
node --check static/app.js
node --check static/web_bt.js
python -m unittest discover -s tests -v
```
