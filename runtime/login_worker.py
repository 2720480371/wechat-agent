"""Managed login only. No sync loop, client attachment, or message sending."""
import argparse
import contextlib
import io
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "wechat39"))
sys.path.insert(0, str(HERE / "wechat39" / "login"))
from proto.longlink import encode_sync_key


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", required=True)
    parser.add_argument("--identity-file", required=True)
    parser.add_argument("--idc", default="112.53.48.186")
    args = parser.parse_args()
    directory = Path(args.directory).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    from device_identity import configure_identity
    configure_identity(args.identity_file)
    import qrlogin
    output = sys.stdout

    def emit(state, **data):
        output.write(json.dumps({"state": state, **data}, ensure_ascii=True) + "\n")
        output.flush()

    class Trace(qrlogin.qa.AuthTrace):
        def add(self, stage, state, **kwargs):
            super().add(stage, state, **kwargs)
            if stage == "CheckLoginQRCode" and state in ("waiting", "scanned", "confirmed", "expired", "cancelled"):
                emit(state)
            elif stage in ("ManualAuth", "SecAutoAuth") and state in ("sending", "accepted"):
                emit("authenticating", stage=stage)

    # Keep all existing evidence inside the private run, never the source tree.
    qrlogin.ROOT = directory
    trace = Trace(directory / "trace.json")
    target = {"host": qrlogin.wire39.SHORT_HOST, "idc": args.idc}
    stage = "GetLoginQRCode"
    try:
        # Existing helpers occasionally print server data. Only allow structured,
        # whitelisted status events to cross the process boundary.
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            for refresh in range(9):  # Same initial QR + eight refreshes as baseline.
                try:
                    stage = "GetLoginQRCode"
                    challenge, _ = qrlogin.get_challenge(trace, target)
                    stage = "QRImage"
                    image = challenge.save_image(directory)
                    image = qrlogin.save_scan_image(image) or image
                    emit("waiting", imageFile=str(image), refresh=refresh,
                         pollInterval=challenge.poll_interval,
                         expiresAt=int((time.time() + max(0, challenge.expires_at - time.monotonic())) * 1000),
                         scanBefore=int((time.time() + min(240, max(0, challenge.expires_at - time.monotonic()))) * 1000))
                    stage = "CheckLoginQRCode"
                    notice = qrlogin.poll(target, challenge, trace)
                    break
                except qrlogin.qa.AuthError as exc:
                    if "expired" not in str(exc) or refresh >= 8:
                        raise
                    emit("expired", refresh=refresh)
            stage = "ManualAuth"
            result, last = qrlogin.run_manual_auth(challenge, notice, trace, target)
            stage = "SecAutoAuth"
            result, meta = qrlogin.run_sec_auto_auth(result, last["meta"], trace, target)
            # run_sec_auto_auth returns the response Pack metadata separately.
            # The accepted helper retains raw response in its private evidence.
            stage = "SessionHandoff"
            response = (directory / "analysis/wechat39/evidence/edge_secautoauth_response.bin").read_bytes()
            endpoint = qrlogin.longlink_endpoint(response)
            session = directory / "session.json"
            qrlogin.save_session(session, challenge, notice, result, meta, endpoint)
            saved = json.loads(session.read_text("utf-8"))
            # A fresh empty cursor uses the existing codec's nested SyncKey
            # wrapper. Never reuse a different account's saved cursor.
            saved["sync_key"] = encode_sync_key([]).hex()
            qrlogin.qa._atomic_json(session, saved)
            trace.finish(False)  # A written session is not a successful NewSync.
            emit("session-ready", sessionFile=str(session))
    except Exception as exc:
        # Do not leak server messages, temporary passwords, tokens or response hex.
        ret = getattr(exc, "ret", None)
        qr_states = [event["state"] for event in trace.events
                     if event["stage"] == "CheckLoginQRCode"
                     and event["state"] in ("waiting", "scanned", "confirmed", "expired", "cancelled")]
        diagnostic = {"stage": stage, "ret": ret, "error_type": type(exc).__name__,
                      "qr_state": qr_states[-1] if qr_states else None}
        qrlogin.qa._atomic_json(directory / "diagnostic.json", diagnostic)
        trace.add("ManagedLogin", "failed", ret=ret, detail=diagnostic)
        labels = {"GetLoginQRCode": "获取二维码", "QRImage": "处理二维码图片",
                  "CheckLoginQRCode": "轮询扫码状态", "ManualAuth": "扫码后认证",
                  "SecAutoAuth": "建立登录会话", "SessionHandoff": "保存会话凭据"}
        code = "，ret=%d" % ret if ret is not None else "，无返回码"
        emit("failed", error="微信登录失败：%s（%s%s，%s）。未自动重试认证；请提供此错误信息排查。" % (
            labels[stage], stage, code, type(exc).__name__))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
