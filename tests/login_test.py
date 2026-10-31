"""Offline protocol guard / managed worker tests. No remote requests."""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "runtime/wechat39"))
sys.path.insert(0, str(ROOT / "runtime/wechat39/login"))
import qrlogin
from proto import qrcode_auth as qa


class Guards(unittest.TestCase):
    def test_sec_autoauth_has_the_same_one_redirect_ceiling(self):
        for returns, expected in (([0], 1), ([-13], 1), ([-301, 0], 2), ([-301, -301], 2)):
            with self.subTest(returns=returns), tempfile.TemporaryDirectory() as d:
                calls = []

                def send(*args, **kwargs):
                    calls.append(1)
                    return str(returns[len(calls)-1]).encode(), {"cookie": b"2" * 15}

                with patch.object(qrlogin.manualauth, "ClientKey", return_value=object()), patch.object(qrlogin.secautoauth, "build_request", return_value=b"test-request"), patch.object(qrlogin.secautoauth, "call", side_effect=send), patch.object(qrlogin.wire39, "base_response", side_effect=lambda raw: (int(raw), "test")), patch.object(qa, "parse_idc_redirect", return_value={}), patch.object(qrlogin, "pick_short_host", return_value="127.0.0.2"), patch.object(qrlogin, "_evidence", return_value=Path(d)), patch.object(qrlogin.manualauth, "parse_auth_response", return_value={}), contextlib.redirect_stdout(io.StringIO()):
                    invoke = lambda: qrlogin.run_sec_auto_auth({"session_key": b"S" * 16, "auto_auth_key": b"A", "uin": 1}, {"cookie": b"T" * 15}, qa.AuthTrace(Path(d) / "trace.json"), {"idc": "127.0.0.1"})
                    if returns[-1] == 0:
                        invoke()
                    else:
                        with self.assertRaises(qa.AuthError):
                            invoke()
                    self.assertEqual(len(calls), expected)

    def test_one_auth_send_and_at_most_one_redirect(self):
        for returns, expected in (([0], 1), ([-13], 1), ([-301, 0], 2), ([-301, -301], 2)):
            with self.subTest(returns=returns), tempfile.TemporaryDirectory() as d:
                calls = []

                def send():
                    calls.append(1)
                    return str(returns[len(calls)-1]).encode()

                with patch.object(qa, "base_response", side_effect=lambda raw: (int(raw), "test")), patch.object(qa, "parse_idc_redirect", return_value={}):
                    guard = qa.ManualAuthGuard(qa.AuthTrace(Path(d) / "trace.json"), emit=lambda *_: None)
                    if returns[-1] == 0:
                        guard.execute(send, lambda _: True)
                    else:
                        with self.assertRaises(qa.AuthError):
                            guard.execute(send, lambda _: True)
                    self.assertEqual(len(calls), expected)
                    with self.assertRaises(qa.AuthError):
                        guard.execute(send, lambda _: True)

    def test_managed_worker_preserves_notifykey_t2_and_emits_only_whitelist(self):
        spec = importlib.util.spec_from_file_location("login_worker", ROOT / "runtime/login_worker.py")
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        with tempfile.TemporaryDirectory() as directory:
            d = Path(directory)

            class Challenge:
                poll_interval = 5
                expires_at = 10**12
                notify_key = b"N" * 16

                def save_image(self, _):
                    image = d / "qrcode_login.png"
                    image.write_bytes(b"OFFLINE_TEST_IMAGE")
                    return image

            challenge = Challenge()
            result = dict(uin=1, session_key=b"S" * 16, auto_auth_key=b"A" * 20, account={})

            def poll(target, actual, trace):
                self.assertIs(actual, challenge)
                trace.add("CheckLoginQRCode", "scanned")
                trace.add("CheckLoginQRCode", "confirmed")
                return dict(wxid="test_self", nickname="offline")

            def manual(actual, notice, trace, target):
                self.assertEqual(actual.notify_key, b"N" * 16)
                print("SECRET_TEMPORARY_PASSWORD_MUST_NOT_LEAK")
                return result, dict(meta=dict(cookie=b"T" * 15))

            def auto(actual, meta, trace, target):
                self.assertEqual(meta["cookie"], b"T" * 15)
                evidence = d / "analysis/wechat39/evidence"
                evidence.mkdir(parents=True)
                (evidence / "edge_secautoauth_response.bin").write_bytes(b"test")
                return result, dict(cookie=b"2" * 15)

            output = io.StringIO()
            with patch.object(qrlogin, "get_challenge", return_value=(challenge, {})), patch.object(qrlogin, "save_scan_image", return_value=None), patch.object(qrlogin, "poll", side_effect=poll), patch.object(qrlogin, "run_manual_auth", side_effect=manual), patch.object(qrlogin, "run_sec_auto_auth", side_effect=auto), patch.object(qrlogin, "longlink_endpoint", return_value=("127.0.0.1", 80)), patch.object(sys, "argv", ["login_worker", "--directory", str(d), "--identity-file", str(d / "device.json")]), contextlib.redirect_stdout(output):
                self.assertEqual(worker.main(), 0)
            events = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual([event["state"] for event in events], ["waiting", "scanned", "confirmed", "session-ready"])
            self.assertNotIn("SECRET_", output.getvalue())
            saved = json.loads((d / "session.json").read_text())
            self.assertEqual(saved["token"], (b"2" * 15).hex())
            self.assertEqual(saved["session_key"], (b"S" * 16).hex())
            self.assertEqual(saved["sync_key"], "080212020800")
            self.assertFalse(json.loads((d / "trace.json").read_text())["live_login_verified"])


if __name__ == "__main__":
    unittest.main()
