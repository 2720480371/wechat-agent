"""Independent QR login for the 3.9 protocol edge.

    GetLoginQRCode -> qrcode_login.png -> CheckLoginQRCode poll -> ManualAuth
    -> SecAutoAuth -> session_39.json (uin / longlink token / keys)

One ManualAuth and one SecAutoAuth attempt, each with at most one
server-directed -301 resend; any other non-zero return aborts with diagnostics
(no retry loop).  The token the long link accepts comes from SecAutoAuth: the
ManualAuth Pack cookie was never accepted there (10-27 login capture).
Credentials stay in local files; the trace records only lengths and digests.
"""
import argparse
import io
import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
WECHAT39 = HERE.parent
ROOT = WECHAT39.parent
for _p in (str(HERE), str(WECHAT39), str(ROOT)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import manualauth  # noqa: E402
import secautoauth  # noqa: E402
import wire39  # noqa: E402

try:
    from proto import qrcode_auth as qa
except ImportError:  # running from the repository root
    from wechat39.proto import qrcode_auth as qa

GET_PATH = "/cgi-bin/micromsg-bin/getloginqrcode"
CHECK_PATH = "/cgi-bin/micromsg-bin/checkloginqrcode"
# Captured 3.9 secmanualauth goes to this IDC over plain HTTP, not MMTLS.
LOGIN_IDC = os.environ.get("WX39_LOGIN_IDC", "36.155.182.57")
# The 3.9 client sends every login CGI at Pack encoder_version 10010, which
# selects its own pinned hybrid key (wire39.SERVER_HYBRID_PUB_10010).
LOGIN_ENCODER_VERSION = 10010


def _evidence():
    path = ROOT / "analysis" / "wechat39" / "evidence"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _safe_streams():
    """A nickname emoji must never kill a live login on a GBK console."""
    for stream in (sys.stdout, sys.stderr):
        try:
            if stream.isatty():
                stream.reconfigure(errors="backslashreplace")
            else:
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, ValueError, OSError):
            pass


_safe_streams()


# The 3.9 client sign-extends the client version to 64 bits in every login
# base request (captured GetLoginQRCode/CheckLoginQRCode/secmanualauth) and
# sends a 1-byte zero session key there; the QR AES key travels in the request
# body, never in BaseRequest.  Scenes: 232 GetQR, 233 CheckQR, 1 ManualAuth.
VERSION64 = wire39.VERSION | 0xFFFFFFFF00000000
GET_SCENE = 232
CHECK_SCENE = 233


def base_request(scene=0):
    return (wire39.ld(1, b"\x00") + wire39.fv(2, 0)
            + wire39.ld(3, wire39.DEVICE_ID.encode("ascii"))
            + wire39.fv(4, VERSION64)
            + wire39.ld(5, wire39.DEVICE_TYPE.encode("utf-8"))
            + wire39.fv(6, scene))


def get_qr_request():
    rnd = os.urandom(16)
    request = (wire39.ld(1, base_request(GET_SCENE))
               + wire39.ld(2, wire39.fv(1, len(rnd)) + wire39.ld(2, rnd))
               + wire39.fv(3, 0)
               + wire39.ld(4, wire39.DEVICE_NAME.encode("utf-8")))
    # The 3.9 client also sends its security extras here (f5 wxid, f9 RSA blob,
    # f10 checkdata, f11 ExtSpamInfo).  Replay a captured set only for an
    # explicit experiment: WX39_GETQR_EXTRA=<json with a "fields" hex map>.
    extra = os.environ.get("WX39_GETQR_EXTRA")
    if extra:
        fields = json.loads(Path(extra).read_text("utf-8"))["fields"]
        for number in sorted(fields, key=int):
            request += wire39.ld(int(number), bytes.fromhex(fields[number]))
    return request


def ascii_qr(image_bytes, width=66):
    """Render the QR as text blocks; the PNG file stays authoritative."""
    try:
        from PIL import Image
    except ImportError:
        return "(PIL not installed; scan the PNG)"
    image = Image.open(io.BytesIO(image_bytes)).convert("L")
    image = image.resize((width, width), Image.BOX)
    lines = []
    for y in range(width):
        row = "".join("██" if image.getpixel((x, y)) < 128 else "  "
                      for x in range(width))
        lines.append(row)
    return "\n".join(lines)


def save_scan_image(path, target=1200):
    """Make the server PNG scannable off a screen.

    The 185x185 server image is 37 modules with a transparent background
    (white modules are alpha=0 over black RGB) and no quiet zone, so a naive
    convert("L") renders solid black.  Flatten onto white, add the 4-module
    quiet zone, then upscale by whole pixels.
    """
    try:
        from PIL import Image
    except ImportError:
        return None
    source = Image.open(path).convert("RGBA")
    flat = Image.new("L", source.size, 255)
    flat.paste(source.convert("L"), (0, 0), source.getchannel("A"))
    flat = flat.point(lambda v: 255 if v >= 128 else 0)
    module = max(1, round(flat.width / 37.0))
    margin = module * 4
    big = Image.new("L", (flat.width + 2 * margin, flat.height + 2 * margin), 255)
    big.paste(flat, (margin, margin))
    scale = max(2, target // big.width)
    big = big.resize((big.width * scale, big.height * scale), Image.NEAREST)
    out = Path(path).with_name("qrcode_login_big.png")
    big.save(out)
    return out


def get_challenge(trace, target):
    plain = None
    try:
        plain, meta = wire39.cgi_call_http(502, GET_PATH, get_qr_request(),
                                           host=target["idc"], uin=0, cookie=b"",
                                           encoder_version=LOGIN_ENCODER_VERSION)
        challenge = qa.QRChallenge.parse(plain)
    except Exception as exc:
        trace.add("GetLoginQRCode", "halted", ret=getattr(exc, "ret", None),
                  response=plain, detail={"error_type": type(exc).__name__})
        raise
    trace.add("GetLoginQRCode", "accepted", ret=0, response=plain,
              detail={"uuid": challenge.uuid,
                      "notify_key_len": len(challenge.notify_key),
                      "poll_interval": challenge.poll_interval})
    return challenge, meta


def poll(target, challenge, trace):
    def check(uuid):
        # The AES key binds a check to its GetQR session through the request
        # body (f2), exactly as the client does; BaseRequest.sessionKey stays a
        # 1-byte zero there, and the scene is the client's CheckQR scene.
        request = qa.check_request(base_request(CHECK_SCENE),
                                   challenge.notify_key, uuid)
        return wire39.cgi_call_http(503, CHECK_PATH, request,
                                    host=target["idc"], uin=0, cookie=b"",
                                    encoder_version=LOGIN_ENCODER_VERSION)

    return qa.poll_qrcode(check, challenge, trace, ROOT, emit=print)


def pick_short_host(nodes):
    for node in nodes["short"]:
        if node["port"] == 80 and node["ip"]:
            return node["ip"]
    for node in nodes["short"]:
        if node["port"] == 80 and node["domain"]:
            return node["domain"]
    for mapping in nodes["dns"]:
        if mapping["origin"] == wire39.SHORT_HOST and mapping["substitute"]:
            return mapping["substitute"]
    return None


def run_manual_auth(challenge, notice, trace, target):
    state = {}
    last = {}
    # Login-phase requests carry uin 0 and an empty Pack cookie (captured 3.9
    # secmanualauth); only the response header yields the longlink token.
    # rsa.aes and baseRequest.sessionKey must be the AESKey the server returned
    # with the QR code, or the edge cannot join this request to the confirmed
    # QR session and answers -13.
    print("confirmed QR: wxid=%s session_key=%dB; ManualAuth via %s" % (
        notice["wxid"], len(challenge.notify_key), target["idc"]))

    def send():
        client = manualauth.ClientKey()
        state["client"] = client
        # An accepted ManualAuth is a one-time asset: without the raw response
        # and this request's private key a parser bug would cost another scan.
        try:
            from cryptography.hazmat.primitives import serialization
            _evidence().joinpath("edge_manualauth_clientkey.pem").write_bytes(
                client.priv.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption()))
        except (OSError, AttributeError):
            pass
        request = manualauth.build_request(
            client, username=notice["wxid"],
            password=notice["temporary_password"],
            session_key=challenge.notify_key)
        plain, meta = wire39.cgi_call_http(
            manualauth.CGI, manualauth.PATH, request,
            host=target["idc"], uin=0, cookie=b"",
            encoder_version=LOGIN_ENCODER_VERSION)
        last["plain"] = plain
        last["meta"] = meta
        # Retain rejected responses too: the guard raises before the success path.
        # These bytes can contain credentials and must stay in this private run.
        try:
            _evidence().joinpath("edge_manualauth_response.bin").write_bytes(plain)
        except OSError as exc:
            trace.add("ManualAuth", "evidence_write_failed",
                      detail={"error_type": type(exc).__name__})
        try:
            _evidence().joinpath("edge_manualauth_meta.json").write_text(
                json.dumps({"idc": target["idc"], "uin": meta.get("uin"),
                            "cookie": (meta.get("cookie") or b"").hex(),
                            "version": meta.get("version")}, indent=1),
                encoding="utf-8")
        except OSError:
            pass
        return plain

    def switch_idc(nodes):
        host = pick_short_host(nodes)
        print("IDC redirect: long=%d short=%d dns=%d picked=%s (was %s)" % (
            len(nodes["long"]), len(nodes["short"]), len(nodes["dns"]),
            host, target["idc"]))
        if not host or host == target["idc"]:
            return False
        target["idc"] = host
        return True

    response = qa.ManualAuthGuard(trace).execute(send, switch_idc)
    return manualauth.parse_auth_response(response, state["client"]), last


def run_sec_auto_auth(result, meta, trace, target):
    """Exchange the ManualAuth material for the longlink token.

    The 3.9 client sends /cgi-bin/micromsg-bin/secautoauth right after
    ManualAuth, carrying the ManualAuth Pack cookie and the AutoAuthKey; its
    response is another UnifyAuthResponse whose Pack cookie is the token the
    long link accepts.  Same circuit breaker as ManualAuth: one send, at most
    one server-directed -301 resend, any other non-zero aborts.
    """
    attempts = [0]
    state = {}

    def send():
        attempts[0] += 1
        client = manualauth.ClientKey()
        state["client"] = client
        request = secautoauth.build_request(
            client, session_key=result["session_key"],
            auto_auth_key=result["auto_auth_key"], uin=result["uin"])
        plain, meta2 = secautoauth.call(
            request, host=target["idc"], uin=result["uin"],
            token=meta.get("cookie") or b"")
        state["plain"], state["meta"] = plain, meta2
        try:
            _evidence().joinpath("edge_secautoauth_response.bin").write_bytes(plain)
        except OSError as exc:
            trace.add("SecAutoAuth", "evidence_write_failed",
                      detail={"error_type": type(exc).__name__})
        ret, message = wire39.base_response(plain)
        print("SecAutoAuth attempt=%d host=%s req=%dB ret=%d bytes=%d "
              "message=%r" % (attempts[0], target["idc"], len(request), ret,
                              len(plain), message))
        sys.stdout.flush()
        if ret not in (0, -301):
            trace.add("SecAutoAuth", "aborted", ret=ret, response=plain,
                      detail={"attempt": attempts[0], "idc": target["idc"]})
            raise qa.AuthError(
                "SecAutoAuth ret=%d (%r); no retry" % (ret, message), ret=ret)
        return ret, plain

    ret, plain = send()
    if ret == -301:
        nodes = qa.parse_idc_redirect(plain)
        host = pick_short_host(nodes)
        if not host or host == target["idc"]:
            raise qa.AuthError("SecAutoAuth -301 but no new IDC node", ret=ret)
        print("SecAutoAuth IDC redirect: %s -> %s" % (target["idc"], host))
        target["idc"] = host
        ret, plain = send()
        if ret != 0:
            trace.add("SecAutoAuth", "aborted", ret=ret, response=plain,
                      detail={"attempt": attempts[0], "idc": target["idc"]})
            raise qa.AuthError(
                "SecAutoAuth ret=%d after the single -301 resend; no retry"
                % ret, ret=ret)
    trace.add("SecAutoAuth", "accepted", ret=0, response=plain,
              detail={"attempt": attempts[0], "idc": target["idc"]})
    return manualauth.parse_auth_response(plain, state["client"]), state["meta"]


def longlink_endpoint(response):
    """Prefer a server-issued long-link node; fall back to the default edge."""
    try:
        nodes = qa.parse_network(response)
    except (qa.AuthError, wire39.WireError):
        nodes = None
    for node in (nodes or {}).get("long") or []:
        host = node["ip"] or node["domain"]
        if host:
            return host, node["port"]
    return "long.weixin.qq.com", 8080


def save_session(path, challenge, notice, result, meta, endpoint):
    cookie = meta.get("cookie") or b""
    if len(cookie) != 15:
        raise qa.AuthError(
            "SecAutoAuth cookie is %d bytes, not the 15-byte longlink token; "
            "response headers: %r" % (len(cookie), meta))
    if not result["uin"]:
        raise qa.AuthError("SecAutoAuth response has uin=0")
    if meta.get("uin") and meta["uin"] != result["uin"]:
        raise qa.AuthError("uin mismatch: body=%d header=%d" % (
            result["uin"], meta["uin"]))
    account = result["account"] or {}
    qa._atomic_json(path, {
        "uin": result["uin"],
        "token": cookie.hex(),
        "host": endpoint[0],
        "port": endpoint[1],
        "wxid": notice["wxid"],
        "nickname": notice.get("nickname", ""),
        "alias": account.get("alias", ""),
        "mobile": account.get("mobile", ""),
        "device_id": wire39.DEVICE_ID,
        "device_name": wire39.DEVICE_NAME,
        "session_key": result["session_key"].hex(),
        "auto_auth_key": result["auto_auth_key"].hex(),
        "created_at": int(time.time()),
    })
    return cookie


def mirror_trace(trace, canonical):
    """Copy this run's trace to the canonical path (best effort)."""
    try:
        Path(canonical).write_text(Path(trace.path).read_text("utf-8"),
                                   encoding="utf-8")
    except OSError:
        pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trace", default=str(ROOT / "qrcode_auth_trace.json"))
    parser.add_argument("--session", default=str(ROOT / "session_39.json"))
    parser.add_argument("--host", default=None,
                        help="short-link host (default: WX39_SHORT_HOST)")
    parser.add_argument("--idc", default=None,
                        help="login IDC for ManualAuth (default: WX39_LOGIN_IDC)")
    parser.add_argument("--no-ascii", action="store_true")
    parser.add_argument("--no-manual-auth", action="store_true",
                        help="stop after the confirmed QR notification")
    parser.add_argument("--verified", action="store_true",
                        help="mark live_login_verified after a verified handoff")
    args = parser.parse_args(argv)

    trace = qa.AuthTrace(args.trace)
    target = {"host": args.host or wire39.SHORT_HOST,
              "idc": args.idc or LOGIN_IDC}
    print("device: %s / %s / %s; short host: %s; login IDC: %s" % (
        wire39.DEVICE_ID, wire39.DEVICE_NAME, wire39.DEVICE_TYPE,
        target["host"], target["idc"]))
    # An unscanned QR is invalidated by the server after ~240s and the 3.9
    # client then shows a fresh one; refresh in place (bounded) so a scan at
    # any point in the window still reaches ManualAuth.
    max_refresh = int(os.environ.get("WX39_QR_REFRESH", "8"))
    for attempt in range(max_refresh + 1):
        try:
            challenge, _ = get_challenge(trace, target)
            # A second live run overwrote the first one's trace; keep each run
            # separate and mirror the final state back to the canonical file.
            trace.rebind(Path(args.trace).with_name(
                "qrcode_auth_trace.%s.json" % challenge.uuid))
            image_path = challenge.save_image(ROOT)
            remaining = max(0, challenge.expires_at - time.monotonic())
            print("GetLoginQRCode ok: uuid=%s notify_key=%dB poll=%.1fs" % (
                challenge.uuid, len(challenge.notify_key),
                challenge.poll_interval))
            print("QR image: %s" % image_path)
            big_path = save_scan_image(image_path)
            if big_path:
                print("Large QR (scan this one): %s" % big_path)
            # The response lifetime is ~290s, but the server invalidates an
            # unscanned code after ~240s (observed ret=-2007 at t+241s), so
            # warn on the shorter window.
            scan_seconds = min(remaining, 240.0)
            print("Scan this code with the small account within %.0fs (by %s; "
                  "server may invalidate an unscanned code after ~240s); do "
                  "not close this window." % (
                      scan_seconds,
                      time.strftime("%H:%M:%S",
                                    time.localtime(time.time() + scan_seconds))))
            print("Terminal preview (the PNG is authoritative):")
            if not args.no_ascii:
                print(ascii_qr(challenge.image))
            sys.stdout.flush()
            notice = poll(target, challenge, trace)
            break
        except qa.AuthError as exc:
            if "expired" not in str(exc) or attempt >= max_refresh:
                raise
            print("QR expired unscanned; new code %d/%d" % (
                attempt + 1, max_refresh))
            sys.stdout.flush()

    try:
        print("QR confirmed: wxid=%s nickname=%s" % (
            notice["wxid"], notice["nickname"]))
        if args.no_manual_auth:
            return 0

        result, last = run_manual_auth(challenge, notice, trace, target)
        print("ManualAuth ok: uin=%d session_key=%dB auto_auth_key=%dB host=%s" % (
            result["uin"], len(result["session_key"]),
            len(result["auto_auth_key"]), target["idc"]))
        result, last = run_sec_auto_auth(result, last["meta"], trace, target)
        print("SecAutoAuth ok: uin=%d session_key=%dB auto_auth_key=%dB "
              "token=%s.." % (
                  result["uin"], len(result["session_key"]),
                  len(result["auto_auth_key"]),
                  (last["meta"].get("cookie") or b"").hex()[:8]))
        endpoint = longlink_endpoint(last["plain"])
        cookie = save_session(args.session, challenge, notice, result,
                              last["meta"], endpoint)
        print("longlink edge: %s:%d" % endpoint)
        trace.add("SessionHandoff", "written",
                  detail={"uin": result["uin"], "token_len": len(cookie),
                          "session_key_len": len(result["session_key"]),
                          "auto_auth_key_len": len(result["auto_auth_key"]),
                          "session_file": str(Path(args.session).resolve())})
        trace.finish(args.verified)
        print("session written: %s" % Path(args.session).resolve())
        print("handoff: WX39_AUTH_MODE=qrcode WX39_QR_SESSION=%s" % args.session)
        return 0
    finally:
        mirror_trace(trace, args.trace)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (qa.AuthError, wire39.WireError) as exc:
        print("AUTH ABORTED: %s" % exc, file=sys.stderr)
        print("trace: %s" % (ROOT / "qrcode_auth_trace.json"), file=sys.stderr)
        sys.exit(1)
