"""ManualAuth (cgi 252) for the 3.9 QR login channel.

Field numbers and wire layout mirror a captured 3.9.12.51 secmanualauth
request (analysis/wechat39/evidence/login_plaintext_capture.json, rec12,
protocol reference):

  RsaReqData  1:{1:16, 2:AES key} 2:{1:713, 2:{1:57, 2:ECDH pub}}
              3:wxid 4:"extdevnewpwd_<base64>" 5:"" (empty, present)
  AesReqData  1:BaseRequest{1:b"\\x00", 4:0xfffffffff2542033, 5:OS, 6:1}
              2:BaseAuthReqInfo 4:softtype XML 5:0 7:process signature
              8:hostname 9:OS 10:"zh_CN" 11:"8" 13:1 15/16/17:OS
              19:"0" 22:2 24:ExtSpamInfo{CcData}

The QR notification's temporary-password field already carries the whole
`extdevnewpwd_<base64>` credential (server-issued), so it is sent verbatim
in RsaReqData field 4; the 3.9 client leaves password2 empty and puts a
single zero byte in BaseRequest.sessionKey.

Private device reports are not distributed. User-supplied WX39_CCDATA,
WX39_SOFTINFO_XML and WX39_SIGNATURE overrides remain private. Fresh
public-build login must be verified separately with the account owner.

The response is UnifyAuthResponse: field 3 (AuthParam) carries uin, the
server ECDH key, the encrypted SessionKey and the AutoAuthKey.  SessionKey
is AES-128-CBC(key=iv=MD5(shared X)) of the session buffer.
"""
import hashlib
import os
import time
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec

import wire39

PATH = "/cgi-bin/micromsg-bin/secmanualauth"
# 3.9 WXCGIUrl resolver: secmanualauth -> 0xFC (252); 713 is the EC nid.
CGI = 252
NID_LOGIN = 713

ROOT = Path(__file__).resolve().parents[2]
CCDATA_FILE = ROOT / "analysis" / "wechat39" / "evidence" / "manualauth_ccdata.bin"

OS_TYPE = wire39.DEVICE_TYPE
LANG = "zh_CN"
TIMEZONE = "8"
BUNDLE_ID = "0"
CHANNEL = 1
INPUT_TYPE = 2

# BaseAuthReqInfo as sent by 3.9.12.51: {2:{1:"", 4:{1:1, 2:b"\\x00"}}}.
BASE_REQ_INFO = bytes.fromhex("12090a0022050801120100")

# Neutral public defaults: never distribute a developer's hardware report.
# Private, user-supplied protocol overrides remain supported.
SOFTTYPE_XML = "<softtype></softtype>"
SIGNATURE = ""


def softinfo_xml():
    return os.environ.get("WX39_SOFTINFO_XML", SOFTTYPE_XML)


def process_signature():
    path = os.environ.get("WX39_SIGNATURE_FILE")
    if path:
        # Exact bytes: the client's 226-byte signature ends in a newline that
        # a shell env assignment would strip.
        return Path(path).read_bytes().decode("utf-8")
    return os.environ.get("WX39_SIGNATURE", SIGNATURE)


def _refresh_ccdata(blob):
    """Stamp the ExtSpamInfo wrapper's field 4 with the request time.

    The client rebuilds the wrapper for every ManualAuth (captured field 4 ==
    the request second, dt=0); only the encrypted report inside is replayed.
    """
    try:
        fields = wire39.parse_pb(blob)
    except wire39.WireError:
        return blob
    now = int(time.time())
    out = bytearray()
    for num, wire, value in fields:
        if num == 4 and wire == 0:
            value = now
        if wire == 0:
            out += wire39.fv(num, value)
        elif wire == 2:
            out += wire39.ld(num, value)
        else:
            return blob
    return bytes(out)


def ext_spam_data():
    """CcData payload ({1:"00000001\\0", 2:15, 3:<encrypted report>, 4:ts})."""
    spec = os.environ.get("WX39_CCDATA")
    if spec is not None:
        if spec.lower() in ("", "none", "off"):
            return None
        return _refresh_ccdata(Path(spec).read_bytes())
    if CCDATA_FILE.exists():
        return _refresh_ccdata(CCDATA_FILE.read_bytes())
    return None


def base_request(uin=0, scene=1):
    # The client writes clientVersion as a sign-extended int64 when bit 31
    # is set (captured: 0xFFFFFFFFF2542033 for 3.9.12.51).
    version = wire39.VERSION
    if version & 0x80000000:
        version |= 0xFFFFFFFF00000000
    return (wire39.ld(1, b"\x00") + wire39.fv(2, uin)
            + wire39.ld(3, wire39.DEVICE_ID.encode("ascii"))
            + wire39.fv(4, version)
            + wire39.ld(5, OS_TYPE.encode("utf-8"))
            + wire39.fv(6, scene))


def ext_spam_field(ccdata):
    """AesReqData field 24: SKBuiltinString_{WCExtInfo{3:CcData}}."""
    cc_buffer = wire39.fv(1, len(ccdata)) + wire39.ld(2, ccdata)
    wcext = wire39.ld(3, cc_buffer)
    return wire39.fv(1, len(wcext)) + wire39.ld(2, wcext)


class ClientKey:
    """Client side of the login ECDH exchange (secp224r1, nid 713)."""

    def __init__(self):
        self.priv = ec.generate_private_key(ec.SECP224R1())
        self.public = self.priv.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)

    def shared_md5(self, server_public):
        server = ec.EllipticCurvePublicKey.from_encoded_point(
            ec.SECP224R1(), server_public)
        shared = self.priv.exchange(ec.ECDH(), server)
        return hashlib.md5(shared).digest()


def build_request(client, *, username, password, session_key=None,
                  notify_key=None, uin=0):
    """RsaReqData + AesReqData for the QR channel.

    `password` must be the QR notification's temporary-password value, which
    the 3.9 server issues as a complete `extdevnewpwd_<base64>` string.
    `session_key` is the 16-byte AES key returned with the QR code; the
    reference client uses it as RsaReqData.aes.key (WXClient.Login.cs:248).
    """
    if not username or not password:
        raise wire39.WireError("ManualAuth needs the QR wxid and temporary password")
    if session_key is None:
        session_key = notify_key
    if session_key is None:
        # Envelope probes may omit the QR session; the QR flow always passes
        # the GetLoginQRCode AES key (qrlogin.build_request).
        session_key = os.urandom(16)
    if len(session_key) != 16:
        raise wire39.WireError("session key must be 16 bytes")
    rsa = (wire39.ld(1, wire39.fv(1, 16) + wire39.ld(2, session_key))
           + wire39.ld(2, wire39.fv(1, NID_LOGIN)
                      + wire39.ld(2, wire39.fv(1, len(client.public))
                                 + wire39.ld(2, client.public)))
           + wire39.ld(3, username.encode("utf-8"))
           + wire39.ld(4, password.encode("utf-8"))
           + wire39.ld(5, b""))
    device = (wire39.ld(1, base_request(uin=uin, scene=1))
              + wire39.ld(2, BASE_REQ_INFO)
              + wire39.ld(4, softinfo_xml().encode("utf-8"))
              + wire39.fv(5, 0)
              + wire39.ld(7, process_signature().encode("utf-8"))
              + wire39.ld(8, wire39.DEVICE_NAME.encode("utf-8"))
              + wire39.ld(9, OS_TYPE.encode("utf-8"))
              + wire39.ld(10, LANG.encode("utf-8"))
              + wire39.ld(11, TIMEZONE.encode("utf-8"))
              + wire39.fv(13, CHANNEL)
              + wire39.ld(15, OS_TYPE.encode("utf-8"))
              + wire39.ld(16, OS_TYPE.encode("utf-8"))
              + wire39.ld(17, OS_TYPE.encode("utf-8"))
              + wire39.ld(19, BUNDLE_ID.encode("utf-8"))
              + wire39.fv(22, INPUT_TYPE))
    ccdata = ext_spam_data()
    if ccdata:
        device += wire39.ld(24, ext_spam_field(ccdata))
    return wire39.ld(1, rsa) + wire39.ld(2, device)


def parse_auth_response(plain, client):
    """Extract uin / SessionKey / AutoAuthKey / account identity."""
    top = wire39.parse_pb(plain)
    auth = wire39.parse_pb(wire39.one(top, 3, 2))
    uin = wire39.one(auth, 1, 0)
    ecdh = wire39.parse_pb(wire39.one(auth, 2, 2))
    server_public = wire39.buffer_data(wire39.one(ecdh, 2, 2))
    session = wire39.parse_pb(wire39.one(auth, 3, 2))
    # AuthParam.SessionKey arrives flat ({1:len, 2:raw ciphertext}); older
    # captures nested another SKBuiltinBuffer inside field 2.
    raw = wire39.one(session, 2, 2)
    try:
        encrypted = wire39.buffer_data(raw)
    except wire39.WireError:
        encrypted = raw
    auto_auth_key = wire39.buffer_data(wire39.one(auth, 4, 2))
    session_key = wire39.aes_cbc_decrypt(client.shared_md5(server_public), encrypted)
    account = {}
    try:
        info = wire39.parse_pb(wire39.one(top, 4, 2))
        account = {
            "wxid": wire39.one(info, 1, 2, b"").decode("utf-8", "replace"),
            "nickname": wire39.one(info, 2, 2, b"").decode("utf-8", "replace"),
            "alias": wire39.one(info, 6, 2, b"").decode("utf-8", "replace"),
            "mobile": wire39.one(info, 5, 2, b"").decode("utf-8", "replace"),
        }
    except wire39.WireError:
        account = {}
    return {
        "uin": uin,
        "session_key": session_key,
        "auto_auth_key": auto_auth_key,
        "account": account,
        "server_public": server_public,
    }
