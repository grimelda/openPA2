#!/usr/bin/env python3
"""Zip-align an APK and sign it with APK Signature Scheme v2 (no Android SDK needed).

    python3 tools/sign_apk_v2.py in.apk out.apk --key key.pem --cert cert.der
    python3 tools/sign_apk_v2.py in.apk out.apk --keystore ks.p12 --storepass pw   # PKCS12 keystore (keytool's default)
    python3 tools/sign_apk_v2.py --genkey key.pem cert.der      # make a signing key once

Implements https://source.android.com/docs/security/features/apksigning/v2 with
RSASSA-PKCS1-v1_5 / SHA-256 (algorithm 0x0103). Requires the `cryptography` package.
Keep key.pem safe: Android only accepts updates signed with the same key.
"""
import hashlib
import struct
import sys
import zipfile
import datetime

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import NameOID

V2_ID = 0x7109871A
ALGO = 0x0103  # RSASSA-PKCS1-v1_5 with SHA2-256
MAGIC = b"APK Sig Block 42"
CHUNK = 1 << 20


def genkey(key_path, cert_path):
    key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "openPA2")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now)
            .not_valid_after(now + datetime.timedelta(days=365 * 30)).sign(key, hashes.SHA256()))
    open(key_path, "wb").write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                 serialization.NoEncryption()))
    open(cert_path, "wb").write(cert.public_bytes(serialization.Encoding.DER))


def align(src, dst):
    """Rewrite the zip: uncompressed entries 4-byte aligned (.so files to 4 KiB), the rest deflated."""
    zin = zipfile.ZipFile(src)
    zout = zipfile.ZipFile(dst, "w")
    for info in zin.infolist():
        data = zin.read(info.filename)
        stored = info.filename == "resources.arsc" or info.filename.endswith((".so", ".png", ".woff2", ".arsc"))
        ni = zipfile.ZipInfo(info.filename, date_time=(2024, 1, 1, 0, 0, 0))
        ni.compress_type = zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED
        ni.external_attr = info.external_attr
        if stored:
            boundary = 4096 if info.filename.endswith(".so") else 4
            hdr_off = zout.fp.tell()
            base = hdr_off + 30 + len(info.filename.encode())
            pad = (-base) % boundary
            ni.extra = b"\0" * pad
        zout.writestr(ni, data)
    zout.close()


def lp(b):  # uint32 length-prefixed
    return struct.pack("<I", len(b)) + b


def find_eocd(apk):
    i = apk.rfind(b"PK\x05\x06")
    if i < 0:
        raise SystemExit("not a zip")
    cd_size, cd_off = struct.unpack("<II", apk[i + 12:i + 20])
    return i, cd_off, cd_size


def digest(sections):
    chunks = []
    for s in sections:
        for o in range(0, len(s), CHUNK):
            c = s[o:o + CHUNK]
            chunks.append(hashlib.sha256(b"\xa5" + struct.pack("<I", len(c)) + c).digest())
    return hashlib.sha256(b"\x5a" + struct.pack("<I", len(chunks)) + b"".join(chunks)).digest()


def load_keystore(path, password):
    from cryptography.hazmat.primitives.serialization import pkcs12
    key, cert, _ = pkcs12.load_key_and_certificates(open(path, "rb").read(), password.encode())
    return key, cert.public_bytes(serialization.Encoding.DER)


def sign(src, dst, key_path, cert_path, keystore=None):
    tmp = dst + ".aligned"
    align(src, tmp)
    apk = open(tmp, "rb").read()
    eocd, cd_off, cd_size = find_eocd(apk)
    entries, cd, eocd_b = apk[:cd_off], apk[cd_off:cd_off + cd_size], apk[eocd:]
    if keystore:
        key, cert = load_keystore(*keystore)
    else:
        key = serialization.load_pem_private_key(open(key_path, "rb").read(), None)
        cert = open(cert_path, "rb").read()
    pub = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)

    d = digest([entries, cd, eocd_b])  # EOCD still points at cd_off == where the block will start
    signed_data = (lp(lp(struct.pack("<I", ALGO) + lp(d)))  # digests
                   + lp(lp(cert))  # certificates
                   + lp(b""))  # additional attributes
    sig = key.sign(signed_data, padding.PKCS1v15(), hashes.SHA256())
    signer = lp(signed_data) + lp(lp(struct.pack("<I", ALGO) + lp(sig))) + lp(pub)
    v2 = lp(lp(signer))
    pair = struct.pack("<Q", 4 + len(v2)) + struct.pack("<I", V2_ID) + v2
    size = len(pair) + 8 + 16
    block = struct.pack("<Q", size) + pair + struct.pack("<Q", size) + MAGIC

    new_eocd = bytearray(eocd_b)
    struct.pack_into("<I", new_eocd, 16, cd_off + len(block))
    open(dst, "wb").write(entries + block + cd + bytes(new_eocd))
    import os
    os.remove(tmp)


if __name__ == "__main__":
    a = sys.argv[1:]
    if a and a[0] == "--genkey":
        genkey(a[1], a[2])
    elif len(a) == 6 and a[2] == "--keystore" and a[4] == "--storepass":
        sign(a[0], a[1], None, None, keystore=(a[3], a[5]))
    elif len(a) == 6 and a[2] == "--key" and a[4] == "--cert":
        sign(a[0], a[1], a[3], a[5])
    else:
        print(__doc__)
        sys.exit(2)
