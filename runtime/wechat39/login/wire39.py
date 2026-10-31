"""3.9 Pack envelope + HybridECDH + MMTLS short-link transport.

The field layout is documented by protocol observations. Cryptographic
operations use the cryptography package; no third-party transport is bundled.
"""
import hashlib
import hmac
import os
import secrets
import socket
import struct
import zlib
from pathlib import Path

from cryptography.hazmat.primitives import serialization, hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = Path(__file__).resolve().parents[2]

# Patched 3.9 clients report 0xF2542033 (base 0xF2542000 | build 0x33).  Override
# only for an experiment that must claim a different build, e.g. the real
# 4.2.0.7 value 0xF2542007 (hooked from Weixin.dll 0xdfd980).
VERSION = int(os.environ.get("WX39_CLIENT_VERSION", "0xF2542033"), 0)
# The patched client's Pack header carries the code-patch constant
# (0xF2542033) while its BaseRequest derives from the resource version
# (0xFFFFFFFFF2542009).  Keep the Pack-header value separate so the edge can
# mirror that asymmetry: WX39_CLIENT_VERSION sets the BaseRequest value,
# WX39_PACK_VERSION the Pack header.  Unset, both stay VERSION as before.
PACK_VERSION = int(os.environ.get("WX39_PACK_VERSION", str(VERSION)), 0)
DEVICE_ID = os.environ.get("WX39_DEVICE_ID", "W32" + secrets.token_hex(6))
DEVICE_NAME = os.environ.get("WX39_DEVICE_NAME", "Wechat-Agent")
DEVICE_TYPE = os.environ.get("WX39_DEVICE_TYPE", "Windows 11 x64")
SHORT_HOST = os.environ.get("WX39_SHORT_HOST", "short.weixin.qq.com")

# Only used to hide the request's random key from the network; the server's
# reply is encrypted to the ephemeral client key generated per request.
# The pinned key is selected by the Pack encoder_version; 10003 is the
# attached-token default, 10010 is what the 3.9 client's login CGIs use
# (recovered from the version-key initializer at 0x181c95f60).
SERVER_HYBRID_PUB = bytes.fromhex(
    "044bb81879aff459ca8f1db3d38eea5d789afaed14765a859a6f70bf06b663f37c"
    "6bd9e05c9f5def4ab796ca2c45b9d9a0f553ac8be51c0f60e087faee24d14510")
SERVER_HYBRID_PUB_10010 = bytes.fromhex(
    "0418388c993665a9dbfadaa5ae3172d094dc5bd44a9f495ab91cc93f86fffadc"
    "db9e2d063b38e5c5e0be47359102d06e79cc3654bfeb0c5b7db4ae97b32a2b575e")
SERVER_HYBRID_KEYS = {10010: SERVER_HYBRID_PUB_10010}


class WireError(RuntimeError):
    pass


class ServerError(WireError):
    """The edge answered with a 5A06 error frame instead of a Pack."""

    def __init__(self, ret, scene, raw=b""):
        self.ret = ret
        self.scene = scene
        self.raw = raw
        super().__init__("server error ret=%d scene=%d" % (ret, scene))


def error_frame(data):
    """(ret, scene) for a 5A06 error frame, else None.

    Layout: 5A06 | int32 ret | 10 zero bytes | varint scene | 4 zero bytes.
    """
    if len(data) < 22 or data[:2] != b"\x5a\x06":
        return None
    ret = struct.unpack(">i", data[2:6])[0]
    try:
        scene, _ = rvi(data, 16)
    except IndexError:
        scene = None
    return ret, scene


def vi(n):
    if n < 0:
        n &= 0xFFFFFFFFFFFFFFFF
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def rvi(buf, i):
    value = 0
    shift = 0
    while True:
        b = buf[i]
        i += 1
        value |= (b & 0x7F) << shift
        if not b & 0x80:
            return value, i
        shift += 7


def ld(field, data):
    return vi((field << 3) | 2) + vi(len(data)) + data


def fv(field, value):
    return vi(field << 3) + vi(value)


def parse_pb(buf):
    out = []
    i = 0
    while i < len(buf):
        key, i = rvi(buf, i)
        field, wire = key >> 3, key & 7
        if wire == 0:
            value, i = rvi(buf, i)
        elif wire == 1:
            value = buf[i:i + 8]
            i += 8
        elif wire == 2:
            size, i = rvi(buf, i)
            value = buf[i:i + size]
            i += size
        elif wire == 5:
            value = buf[i:i + 4]
            i += 4
        else:
            raise WireError("unsupported protobuf wire type %d" % wire)
        out.append((field, wire, value))
    return out


def one(fields, number, wire=None, default=None):
    found = [v for f, w, v in fields if f == number and (wire is None or w == wire)]
    if not found:
        if default is not None:
            return default
        raise WireError("missing protobuf field %d" % number)
    if len(found) != 1:
        raise WireError("duplicate protobuf field %d" % number)
    return found[0]


def buffer_data(raw):
    """SKBuiltinBuffer_t / SKBuiltinString_: {1: length, 2: bytes}."""
    fields = parse_pb(raw)
    data = one(fields, 2, 2)
    size = one(fields, 1, 0, len(data))
    if size != len(data):
        raise WireError("buffer length mismatch")
    return data


def base_response(plain):
    base = parse_pb(one(parse_pb(plain), 1, 2))
    # int32 negatives arrive as 64-bit sign-extended varints; truncate first.
    ret = one(base, 1, 0, 0) & 0xFFFFFFFF
    if ret >= 0x80000000:
        ret -= 0x100000000
    message = one(base, 2, 2, b"")
    if message:
        message = one(parse_pb(message), 1, 2, b"")
    return ret, message.decode("utf-8", "replace")


class Hybrid:
    """Encode the observed EC/GCM protobuf layout with standard primitives."""

    def __init__(self, server_key=None):
        self.priv = ec.generate_private_key(ec.SECP256R1())
        self.public = self.priv.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        remote = ec.EllipticCurvePublicKey.from_encoded_point(
            ec.SECP256R1(), server_key or SERVER_HYBRID_PUB)
        self.key = hashlib.sha256(self.priv.exchange(ec.ECDH(), remote)).digest()[:24]

    def encrypt(self, src):
        context = hashlib.sha256(b"1415" + self.public).digest()
        seed, iv = os.urandom(32), os.urandom(12)
        encrypted_seed = AESGCM(self.key).encrypt(iv, zlib.compress(seed), context)
        seed_field = encrypted_seed[:-16] + iv + encrypted_seed[-16:]
        extracted = hmac.digest(b"security hdkf expand", seed, "sha256")
        material = HKDFExpand(algorithm=hashes.SHA256(), length=56, info=context).derive(extracted)
        authenticated = hashlib.sha256(b"1415" + self.public + seed_field).digest()
        payload = AESGCM(material[:24]).encrypt(iv, zlib.compress(src), authenticated)
        fields = [(1, fv(1, 1)), (2, ld(2, fv(1, 415) + ld(2, self.public))),
                  (3, ld(3, seed_field)), (4, ld(4, b"")),
                  (5, ld(5, payload[:-16] + iv + payload[-16:]))]
        return b"".join(encoded for _, encoded in fields), material[24:] + src

    def decrypt_response(self, body, hash_final):
        values = parse_pb(body)
        public = one(parse_pb(one(values, 1, 2)), 2, 2)
        envelope = one(values, 3, 2)
        if len(envelope) < 28:
            raise WireError("hybrid response too short")
        peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public)
        key = hashlib.sha256(self.priv.exchange(ec.ECDH(), peer)).digest()[:24]
        context = hashlib.sha256(hash_final + b"415" + public + b"1").digest()
        iv = envelope[-28:-16]
        plain = AESGCM(key).decrypt(iv, envelope[:-28] + envelope[-16:], context)
        return zlib.decompress(plain), public


def pack(body, cgi, *, uin=0, cookie=b"\x00" * 15, encoder=12, encoder_version=10003,
         terminal=0x0F, fix=0x00, rqt=0, version=None, crc=0, tail=b"\x00"):
    if version is None:
        version = PACK_VERSION
    header = bytearray([0xBF, 0x02, ((encoder << 4) + len(cookie)) & 0xFF])
    header += struct.pack(">I", version & 0xFFFFFFFF)
    header += struct.pack(">I", uin & 0xFFFFFFFF)
    header += cookie
    header += vi(cgi) + vi(len(body)) + vi(len(body)) + vi(encoder_version)
    header += bytes([terminal & 0xFF]) + vi(crc) + bytes([fix & 0xFF]) \
        + vi(rqt) + tail
    header[1] = (header[1] + ((len(header) << 2) & 0xFF)) & 0xFF
    return bytes(header) + body


def unpack(resp):
    if len(resp) < 16 or resp[0] != 0xBF:
        raise WireError("not a Pack response: %s" % resp[:32].hex())
    header_len = resp[1] >> 2
    if header_len < 12 or header_len > len(resp):
        raise WireError("invalid Pack response header length %d" % header_len)
    zipped = resp[1] & 3
    encoder = resp[2] >> 4
    cookie_len = resp[2] & 0x0F
    i = 3
    version = struct.unpack(">I", resp[i:i + 4])[0]; i += 4
    uin = struct.unpack(">I", resp[i:i + 4])[0]; i += 4
    cookie = resp[i:i + cookie_len]; i += cookie_len
    cgi, i = rvi(resp, i)
    raw_len, i = rvi(resp, i)
    comp_len, i = rvi(resp, i)
    encver, i = rvi(resp, i)
    terminal = resp[i]; i += 1
    checksum, i = rvi(resp, i)
    fix = resp[i]; i += 1
    rqt, i = rvi(resp, i)
    i += 1  # trailing zero
    # Server responses carry a few zero padding bytes before the body; the
    # length field is authoritative, so the parsed field count may be smaller.
    if i > header_len:
        raise WireError("Pack header length %d < parsed %d" % (header_len, i))
    return {"version": version, "uin": uin, "cookie": cookie, "cgi": cgi,
            "raw_len": raw_len, "comp_len": comp_len, "encoder": encoder,
            "encoder_version": encver, "terminal": terminal, "checksum": checksum,
            "fix": fix, "rqt": rqt, "zipped": zipped,
            "body": resp[header_len:]}


def http_request(path, data, *, host, port=80, timeout=20.0):
    """Plain HTTP/1.0 POST to a login IDC, byte-identical headers to the client.

    The 3.9 client's login CGIs (incl. secmanualauth) go straight to an IDC IP
    over HTTP, not through the MMTLS short link (captured in
    analysis/wechat39/evidence/login_capture.json).
    """
    head = (
        "POST %s HTTP/1.0\r\n"
        "Accept: */*\r\n"
        "Cache-Control: no-cache\r\n"
        "Connection: Keep-Alive\r\n"
        "Content-Length: %d\r\n"
        "Content-Type: application/octet-stream\r\n"
        "Host: %s\r\n"
        "User-Agent: MicroMessenger Client\r\n"
        "X-Online-Host: %s\r\n"
        "\r\n" % (path, len(data), host, host)
    ).encode("ascii")
    with socket.create_connection((host, port), timeout) as sock:
        sock.sendall(head + data)
        chunks = []
        while True:
            try:
                chunk = sock.recv(65536)
            except socket.timeout:
                break
            if not chunk:
                break
            chunks.append(chunk)
    raw = b"".join(chunks)
    split = raw.find(b"\r\n\r\n")
    return raw[split + 4:] if split >= 0 else raw


def _decode_response(resp, hybrid, hash_final):
    err = error_frame(resp)
    if err is not None:
        raise ServerError(err[0], err[1], resp)
    meta = unpack(resp)
    if meta["encoder"] != 12:
        raise WireError("unexpected encoder %d" % meta["encoder"])
    plain, server_key = hybrid.decrypt_response(meta["body"], hash_final)
    meta["server_key"] = server_key
    return plain, meta


def cgi_call_http(cgi, path, proto, *, host, port=80, cookie=b"", uin=0,
                  encoder_version=10003):
    """Same as cgi_call but over plain HTTP to a login IDC (client path)."""
    hybrid = Hybrid(SERVER_HYBRID_KEYS.get(encoder_version))
    body, hash_final = hybrid.encrypt(proto)
    resp = http_request(path, pack(body, cgi, uin=uin, cookie=cookie,
                                   encoder_version=encoder_version),
                        host=host, port=port)
    return _decode_response(resp, hybrid, hash_final)


def aes_cbc_decrypt(key, data):
    """AES-CBC/PKCS#7 with IV=key, using the repository's pure-Python AES."""
    try:
        from proto import aes
    except ImportError:  # running with the repository root instead of wechat39/
        from wechat39.proto import aes
    plain = aes.cbc_decrypt(key, key, data)
    if aes.cbc_encrypt(key, key, plain) != data:
        raise WireError("invalid AES-CBC padding")
    return plain
