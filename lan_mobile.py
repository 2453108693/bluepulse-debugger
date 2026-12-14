"""LAN IP discovery, self-signed HTTPS cert generation (for mobile Web Bluetooth), and QR SVGs."""

from __future__ import annotations

import datetime
import io
import ipaddress
import os
from pathlib import Path
import socket
import ssl

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
import qrcode
import qrcode.image.svg


def get_local_ipv4s() -> list[str]:
    """Return local non-loopback IPv4 addresses, prioritizing the default-route interface."""
    found: list[str] = []
    for probe in ("8.8.8.8", "192.168.1.1"):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect((probe, 80))
            ip = sock.getsockname()[0]
            if ip and not ip.startswith("127.") and ip not in found:
                found.append(ip)
        except OSError:
            pass
        finally:
            sock.close()

    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in found:
                found.append(ip)
    except OSError:
        pass

    return found


def ensure_self_signed_cert(cert_dir: Path, ips: list[str]) -> tuple[Path, Path]:
    """Create or refresh a local self-signed ECDSA TLS cert with SAN covering LAN IPs."""
    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / "bluepulse.crt"
    key_path = cert_dir / "bluepulse.key"
    ips_tag = cert_dir / "ips.txt"
    expected_tag = ",".join(sorted(ips))

    if (
        cert_path.exists()
        and key_path.exists()
        and ips_tag.exists()
        and ips_tag.read_text(encoding="utf-8") == expected_tag
    ):
        return cert_path, key_path

    private_key = ec.generate_private_key(ec.SECP256R1())
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, "BluePulse Local Debugger"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "BluePulse"),
    ])

    san_entries: list[x509.GeneralName] = [
        x509.DNSName("localhost"),
        x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
    ]
    for ip in ips:
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip)))
        except ValueError:
            pass

    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .sign(private_key, hashes.SHA256())
    )

    key_path.write_bytes(
        private_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    ips_tag.write_text(expected_tag, encoding="utf-8")
    return cert_path, key_path


def create_tls_context(ips: list[str]) -> ssl.SSLContext:
    cert_dir = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "BluePulse" / "certs"
    cert_path, key_path = ensure_self_signed_cert(cert_dir, ips)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
    return ctx


def make_qr_svg(url: str) -> str:
    """Render an inline SVG QR code for a URL."""
    qr = qrcode.QRCode(border=1, box_size=8, error_correction=qrcode.constants.ERROR_CORRECT_M)
    qr.add_data(url)
    qr.make(fit=True)
    img = qr.make_image(image_factory=qrcode.image.svg.SvgPathImage)
    buf = io.BytesIO()
    img.save(buf)
    return buf.getvalue().decode("utf-8")
