"""Generate a clean multi-resolution Windows .ico file for BluePulse without external deps."""

from __future__ import annotations

import math
from pathlib import Path
import struct
import zlib


def _point_to_segment_dist(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    c1 = vx * wx + vy * wy
    if c1 <= 0:
        return math.hypot(px - ax, py - ay)
    c2 = vx * vx + vy * vy
    if c2 <= c1:
        return math.hypot(px - bx, py - by)
    t = c1 / c2
    return math.hypot(px - (ax + t * vx), py - (ay + t * vy))


def _render_icon_rgba(size: int) -> bytearray:
    buf = bytearray(size * size * 4)
    radius = size * 0.24
    half = size * 0.5
    inner_half = half - size * 0.04 - radius
    stroke = max(1.0, size * 0.072)

    # Bluetooth rune normalized coordinates in [-1, 1]
    segs = [
        ((0.0, -0.56), (0.0, 0.56)),
        ((0.0, -0.56), (0.34, -0.24)),
        ((0.34, -0.24), (-0.30, 0.28)),
        ((0.0, 0.56), (0.34, 0.24)),
        ((0.34, 0.24), (-0.30, -0.28)),
    ]

    for y in range(size):
        ny = (y + 0.5 - half) / (half * 0.88)
        for x in range(size):
            nx = (x + 0.5 - half) / (half * 0.88)

            # Signed distance to rounded square badge
            dx = max(abs(x + 0.5 - half) - inner_half, 0.0)
            dy = max(abs(y + 0.5 - half) - inner_half, 0.0)
            sdf_box = math.hypot(dx, dy) - radius

            bg_alpha = max(0.0, min(1.0, 0.5 - sdf_box))
            if bg_alpha <= 0.0:
                continue

            # Diagonal gradient cyan (#22D3EE) -> deep blue (#2563EB)
            grad = (x + y) / (2.0 * size)
            r = 34 + (37 - 34) * grad
            g = 211 + (99 - 211) * grad
            b = 238 + (235 - 238) * grad

            # Bluetooth glyph SDF
            min_d = 999.0
            for (ax, ay), (bx, by) in segs:
                d = _point_to_segment_dist(nx, ny, ax, ay, bx, by) * (half * 0.88)
                if d < min_d:
                    min_d = d
            glyph_cov = max(0.0, min(1.0, (stroke - min_d) + 0.6))

            r = r * (1.0 - glyph_cov) + 255.0 * glyph_cov
            g = g * (1.0 - glyph_cov) + 255.0 * glyph_cov
            b = b * (1.0 - glyph_cov) + 255.0 * glyph_cov

            idx = (y * size + x) * 4
            buf[idx] = int(max(0, min(255, round(b))))
            buf[idx + 1] = int(max(0, min(255, round(g))))
            buf[idx + 2] = int(max(0, min(255, round(r))))
            buf[idx + 3] = int(max(0, min(255, round(bg_alpha * 255))))
    return buf


def _make_dib_entry(size: int) -> bytes:
    bgra = _render_icon_rgba(size)
    row_bytes = size * 4
    xor_rows = bytearray()
    for y in range(size - 1, -1, -1):
        start = y * row_bytes
        xor_rows.extend(bgra[start : start + row_bytes])

    and_stride = ((size + 31) // 32) * 4
    and_mask = b"\x00" * (and_stride * size)
    header = struct.pack(
        "<IIIHHIIIIII",
        40,
        size,
        size * 2,
        1,
        32,
        0,
        len(xor_rows) + len(and_mask),
        0,
        0,
        0,
        0,
    )
    return header + bytes(xor_rows) + and_mask


def build_ico(output_path: Path, sizes: tuple[int, ...] = (16, 32, 48, 64, 128)) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    images = [_make_dib_entry(s) for s in sizes]
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = bytearray()
    for s, data in zip(sizes, images):
        w_byte = 0 if s >= 256 else s
        entries.extend(struct.pack("<BBBBHHII", w_byte, w_byte, 0, 0, 1, 32, len(data), offset))
        offset += len(data)

    with open(output_path, "wb") as f:
        f.write(header)
        f.write(entries)
        for data in images:
            f.write(data)


def build_png(output_path: Path, size: int) -> None:
    """Write a valid RGBA PNG file using only stdlib zlib + struct."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    bgra = _render_icon_rgba(size)
    raw_rows = bytearray()
    for y in range(size):
        raw_rows.append(0)  # PNG filter type 0 (None)
        row_start = y * size * 4
        for x in range(size):
            idx = row_start + x * 4
            # BGRA -> RGBA
            raw_rows.extend((bgra[idx + 2], bgra[idx + 1], bgra[idx], bgra[idx + 3]))

    def _chunk(tag: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=9)
    png_bytes = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")
    output_path.write_bytes(png_bytes)


if __name__ == "__main__":
    root = Path(__file__).resolve().parent
    out = root / "assets" / "bluepulse.ico"
    build_ico(out)
    icon192 = root / "static" / "icon-192.png"
    icon512 = root / "static" / "icon-512.png"
    build_png(icon192, 192)
    build_png(icon512, 512)
    print(f"Generated {out} ({out.stat().st_size} bytes), {icon192.name}, {icon512.name}")
