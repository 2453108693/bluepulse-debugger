"""Standard Bluetooth SIG UUIDs and Company ID lookup tables."""

from __future__ import annotations

BLUETOOTH_BASE_SUFFIX = "-0000-1000-8000-00805f9b34fb"

STANDARD_SERVICES: dict[str, str] = {
    "1800": "Generic Access",
    "1801": "Generic Attribute",
    "1802": "Immediate Alert",
    "1803": "Link Loss",
    "1804": "Tx Power",
    "1805": "Current Time",
    "1806": "Reference Time Update",
    "1807": "Next DST Change",
    "1808": "Glucose",
    "1809": "Health Thermometer",
    "180a": "Device Information",
    "180d": "Heart Rate",
    "180e": "Phone Alert Status",
    "180f": "Battery Service",
    "1810": "Blood Pressure",
    "1811": "Alert Notification",
    "1812": "Human Interface Device (HID)",
    "1813": "Scan Parameters",
    "1814": "Running Speed and Cadence",
    "1815": "Automation IO",
    "1816": "Cycling Speed and Cadence",
    "1818": "Cycling Power",
    "1819": "Location and Navigation",
    "181a": "Environmental Sensing",
    "181b": "Body Composition",
    "181c": "User Data",
    "181d": "Weight Scale",
    "181e": "Bond Management",
    "181f": "Continuous Glucose Monitoring",
    "1820": "Internet Protocol Support",
    "1821": "Indoor Positioning",
    "1822": "Pulse Oximeter",
    "1824": "Transport Discovery",
    "1826": "Fitness Machine",
    "1827": "Mesh Provisioning",
    "1828": "Mesh Proxy",
    "fe95": "Xiaomi Inc. Service",
    "feaa": "Google Eddystone",
    "feab": "Nokia Beacon",
    "febe": "Bose Corporation",
    "fec7": "Apple Notification Center",
    "fed8": "Google Cast / Nearby",
    "fee0": "Anhui Huami (Amazfit/MiBand)",
    "fee7": "Tencent Holdings",
    "fef5": "Dialog Semiconductor (OTA)",
    "ffe0": "HM-10 / Serial Transparent UART",
    "fff0": "Custom Vendor Service (FFF0)",
}

CUSTOM_FULL_UUIDS: dict[str, str] = {
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART Service (NUS)",
    "6e400002-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART RX (Write)",
    "6e400003-b5a3-f393-e0a9-e50e24dcca9e": "Nordic UART TX (Notify)",
    "0000ffe1-0000-1000-8000-00805f9b34fb": "HM-10 Serial RX/TX (FFE1)",
    "0000ffe2-0000-1000-8000-00805f9b34fb": "HM-10 Serial Control (FFE2)",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455": "Microchip Transparent UART Service",
    "49535343-1e4d-4bd9-ba61-23c647249616": "Microchip Transparent TX",
    "49535343-8841-43f4-a8d4-ecbe34729bb3": "Microchip Transparent RX",
    "8653000a-43e6-47b7-9cb0-5fc21d4ae340": "Telink SPP/UART Service",
    "0003cdd0-0000-1000-8000-00805f9b0131": "USR / WH-BLE Transparent Service",
}

STANDARD_CHARACTERISTICS: dict[str, str] = {
    "2a00": "Device Name",
    "2a01": "Appearance",
    "2a02": "Peripheral Privacy Flag",
    "2a03": "Reconnection Address",
    "2a04": "Peripheral Preferred Connection Parameters",
    "2a05": "Service Changed",
    "2a06": "Alert Level",
    "2a07": "Tx Power Level",
    "2a19": "Battery Level",
    "2a1c": "Temperature Measurement",
    "2a1e": "Intermediate Temperature",
    "2a23": "System ID",
    "2a24": "Model Number String",
    "2a25": "Serial Number String",
    "2a26": "Firmware Revision String",
    "2a27": "Hardware Revision String",
    "2a28": "Software Revision String",
    "2a29": "Manufacturer Name String",
    "2a2a": "IEEE 11073-20601 Regulatory Cert",
    "2a37": "Heart Rate Measurement",
    "2a38": "Body Sensor Location",
    "2a39": "Heart Rate Control Point",
    "2a4a": "HID Information",
    "2a4b": "Report Map",
    "2a4c": "HID Control Point",
    "2a4d": "Report",
    "2a4e": "Protocol Mode",
    "2a50": "PnP ID",
    "2a6e": "Temperature",
    "2a6f": "Humidity",
    "2a76": "UV Index",
    "2aa6": "Central Address Resolution",
    "2ac9": "Resolvable Private Address Only",
    "ffe1": "Serial Data (FFE1)",
    "ffe2": "Serial Config (FFE2)",
    "fff1": "Custom Characteristic (FFF1)",
    "fff2": "Custom Characteristic (FFF2)",
    "fff3": "Custom Characteristic (FFF3)",
    "fff4": "Custom Characteristic (FFF4)",
}

STANDARD_DESCRIPTORS: dict[str, str] = {
    "2900": "Characteristic Extended Properties",
    "2901": "Characteristic User Description",
    "2902": "Client Characteristic Configuration (CCCD)",
    "2903": "Server Characteristic Configuration",
    "2904": "Characteristic Presentation Format",
    "2905": "Characteristic Aggregate Format",
    "2906": "Valid Range",
    "2907": "External Report Reference",
    "2908": "Report Reference",
}

COMPANY_IDS: dict[int, str] = {
    0x0001: "Nokia",
    0x0002: "Intel",
    0x0003: "IBM",
    0x0004: "Toshiba",
    0x0006: "Microsoft",
    0x000A: "Qualcomm",
    0x000D: "Texas Instruments",
    0x000F: "Broadcom",
    0x001D: "Qualcomm",
    0x0030: "ST Microelectronics",
    0x004C: "Apple, Inc.",
    0x0059: "Nordic Semiconductor",
    0x005D: "Realtek Semiconductor",
    0x0075: "Samsung Electronics",
    0x0078: "Nike",
    0x0087: "Garmin",
    0x008A: "Jawbone",
    0x009E: "Bose",
    0x00D2: "Dialog Semiconductor",
    0x00E0: "Google",
    0x010F: "HiSilicon / Huawei",
    0x0131: "Cypress Semiconductor",
    0x0157: "Anhui Huami",
    0x0171: "Amazon",
    0x027D: "Huawei Technologies",
    0x02E5: "Espressif Inc.",
    0x0310: "Sichuan AI-Link",
    0x038F: "Xiaomi Inc.",
    0x0499: "Ruuvi Innovations",
    0x05A7: "Sonos",
    0x060F: "Signify (Philips Hue)",
    0x0757: "Telink Semiconductor",
    0x0822: "Shenzhen Goodix",
    0x093A: "Realtek / Generic",
    0xFFFF: "Internal / Test Vendor",
}


def extract_short_uuid(uuid_str: str) -> str | None:
    """Return lowercase 16-bit hex UUID if uuid_str uses the Bluetooth SIG base UUID."""
    low = uuid_str.strip().lower()
    if len(low) == 4:
        return low
    if len(low) == 8 and low.startswith("0000"):
        return low[4:]
    if low.endswith(BLUETOOTH_BASE_SUFFIX) and low.startswith("0000") and len(low) == 36:
        return low[4:8]
    return None


def format_uuid_label(uuid_str: str, fallback: str = "") -> str:
    """Resolve a human-friendly SIG or known vendor label for a UUID."""
    low = uuid_str.strip().lower()
    if low in CUSTOM_FULL_UUIDS:
        return CUSTOM_FULL_UUIDS[low]
    short = extract_short_uuid(low)
    if short:
        if short in STANDARD_SERVICES:
            return f"{STANDARD_SERVICES[short]} (0x{short.upper()})"
        if short in STANDARD_CHARACTERISTICS:
            return f"{STANDARD_CHARACTERISTICS[short]} (0x{short.upper()})"
        if short in STANDARD_DESCRIPTORS:
            return f"{STANDARD_DESCRIPTORS[short]} (0x{short.upper()})"
    if fallback and fallback.lower() != "unknown":
        return fallback
    return "Custom UUID"


def lookup_company(company_id: int) -> str:
    """Look up Bluetooth SIG Company Identifier name."""
    return COMPANY_IDS.get(company_id, f"Vendor 0x{company_id:04X}")
