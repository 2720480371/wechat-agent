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
    def test_rejected_auth_responses_stay_private_and_are_not_lost(self):
        response = qa.ld(1, qa.fv(1, (-100) & 0xFFFFFFFF)
                         + qa.ld(2, qa.ld(1, b"SECRET_SERVER_MESSAGE")))
        for stage, filename in (("ManualAuth", "edge_manualauth_response.bin"),
                                ("SecAutoAuth", "edge_secautoauth_response.bin")):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as directory:
                d = Path(directory)
                trace = qa.AuthTrace(d / "trace.json")
                output = io.StringIO()
                with contextlib.ExitStack() as stack:
                    stack.enter_context(patch.object(qrlogin, "_evidence", return_value=d))
                    stack.enter_context(patch.object(qrlogin.manualauth, "ClientKey", return_value=object()))
                    parser = stack.enter_context(patch.object(qrlogin.manualauth, "parse_auth_response"))
                    stack.enter_context(contextlib.redirect_stdout(output))
                    if stage == "ManualAuth":
                        stack.enter_context(patch.object(qrlogin.manualauth, "build_request", return_value=b"test-request"))
                        sender = stack.enter_context(patch.object(qrlogin.wire39, "cgi_call_http", return_value=(response, {})))
                        challenge = type("Challenge", (), {"notify_key": b"N" * 16})()
                        invoke = lambda: qrlogin.run_manual_auth(challenge, {
                            "wxid": "offline", "temporary_password": "SECRET_TICKET",
                        }, trace, {"idc": "127.0.0.1"})
                    else:
                        stack.enter_context(patch.object(qrlogin.secautoauth, "build_request", return_value=b"test-request"))
                        sender = stack.enter_context(patch.object(qrlogin.secautoauth, "call", return_value=(response, {})))
                        invoke = lambda: qrlogin.run_sec_auto_auth({
                            "session_key": b"S" * 16, "auto_auth_key": b"A", "uin": 1,
                        }, {"cookie": b"T" * 15}, trace, {"idc": "127.0.0.1"})
                    with self.assertRaises(qa.AuthError) as caught:
                        invoke()
                    self.assertEqual(caught.exception.ret, -100)
                    sender.assert_called_once()
                    parser.assert_not_called()
                self.assertEqual((d / filename).read_bytes(), response)
                self.assertNotIn("SECRET_", trace.path.read_text())
                self.assertFalse((d / "session.json").exists())

    def test_response_storage_failure_does_not_hide_auth_rejection_or_retry(self):
        response = qa.ld(1, qa.fv(1, (-100) & 0xFFFFFFFF))
        with tempfile.TemporaryDirectory() as directory:
            d = Path(directory)
            trace = qa.AuthTrace(d / "trace.json")
            with patch.object(qrlogin, "_evidence", return_value=d), \
                    patch.object(qrlogin.manualauth, "ClientKey", return_value=object()), \
                    patch.object(qrlogin.secautoauth, "build_request", return_value=b"test-request"), \
                    patch.object(qrlogin.secautoauth, "call", return_value=(response, {})) as sender, \
                    patch.object(Path, "write_bytes", side_effect=PermissionError("SECRET_PATH")), \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaises(qa.AuthError) as caught:
                    qrlogin.run_sec_auto_auth({
                        "session_key": b"S" * 16, "auto_auth_key": b"A", "uin": 1,
                    }, {"cookie": b"T" * 15}, trace, {"idc": "127.0.0.1"})
                self.assertEqual(caught.exception.ret, -100)
                sender.assert_called_once()
            self.assertEqual(trace.events[0]["state"], "evidence_write_failed")
            self.assertEqual(trace.events[0]["detail"], {"error_type": "PermissionError"})
            self.assertNotIn("SECRET_", trace.path.read_text())

    def test_qr_rejection_keeps_return_code_without_exposing_server_text(self):
        response = qa.ld(1, qa.fv(1, (-13) & 0xFFFFFFFF)
                         + qa.ld(2, qa.ld(1, b"SECRET_SERVER_MESSAGE")))
        with tempfile.TemporaryDirectory() as directory:
            trace = qa.AuthTrace(Path(directory) / "trace.json")
            with patch.object(qrlogin.wire39, "cgi_call_http", return_value=(response, {})):
                with self.assertRaises(qa.AuthError) as caught:
                    qrlogin.get_challenge(trace, {"idc": "127.0.0.1"})
            self.assertEqual(caught.exception.ret, -13)
            saved = json.loads(trace.path.read_text())
            self.assertEqual(saved["events"][-1]["stage"], "GetLoginQRCode")
            self.assertEqual(saved["events"][-1]["ret"], -13)
            self.assertNotIn("SECRET_SERVER_MESSAGE", trace.path.read_text())
        with self.assertRaises(qa.AuthError) as caught:
            qa.decrypt_notification(response, None)
        self.assertEqual(caught.exception.ret, -13)

    def test_managed_failures_report_phase_and_only_safe_diagnostics(self):
        spec = importlib.util.spec_from_file_location("login_worker", ROOT / "runtime/login_worker.py")
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        for failed_stage in ("GetLoginQRCode", "QRImage", "CheckLoginQRCode", "ManualAuth", "SecAutoAuth", "SessionHandoff"):
            with self.subTest(stage=failed_stage), tempfile.TemporaryDirectory() as directory:
                d = Path(directory)

                class Challenge:
                    poll_interval = 5
                    expires_at = 10**12

                    def save_image(self, _):
                        return d / "qrcode_login.png"

                def fail(*_, **__):
                    print("SECRET_STDOUT_CREDENTIAL")
                    raise qa.AuthError("SECRET_SERVER_MESSAGE", ret=-13)

                def poll(target, challenge, trace):
                    trace.add("CheckLoginQRCode", "scanned")
                    trace.add("CheckLoginQRCode", "confirmed")
                    return {}

                funcs = {
                    "GetLoginQRCode": ("get_challenge", (Challenge(), {})),
                    "QRImage": ("save_scan_image", None),
                    "CheckLoginQRCode": ("poll", poll),
                    "ManualAuth": ("run_manual_auth", ({}, {"meta": {}})),
                    "SecAutoAuth": ("run_sec_auto_auth", ({}, {})),
                }
                output = io.StringIO()
                with contextlib.ExitStack() as stack:
                    for stage, (name, result) in funcs.items():
                        stack.enter_context(patch.object(qrlogin, name, **(
                            {"side_effect": fail} if stage == failed_stage else
                            {"side_effect": result} if callable(result) else {"return_value": result})))
                    stack.enter_context(patch.object(sys, "argv", ["login_worker", "--directory", str(d), "--identity-file", str(d / "device.json")]))
                    stack.enter_context(contextlib.redirect_stdout(output))
                    self.assertEqual(worker.main(), 1)
                events = [json.loads(line) for line in output.getvalue().splitlines()]
                event = events[-1]
                self.assertEqual(event["state"], "failed")
                self.assertIn(failed_stage, event["error"])
                diagnostic = json.loads((d / "diagnostic.json").read_text())
                self.assertEqual(set(diagnostic), {"stage", "ret", "error_type", "qr_state"})
                self.assertEqual(diagnostic["stage"], failed_stage)
                if failed_stage == "SessionHandoff":
                    self.assertIsNone(diagnostic["ret"])
                    self.assertNotIn("ret=0", event["error"])
                else:
                    self.assertEqual(diagnostic["ret"], -13)
                    self.assertIn("ret=-13", event["error"])
                expected_qr_state = "confirmed" if failed_stage in ("ManualAuth", "SecAutoAuth", "SessionHandoff") else None
                self.assertEqual(diagnostic["qr_state"], expected_qr_state)
                shareable = output.getvalue() + (d / "diagnostic.json").read_text()
                self.assertNotIn("SECRET_", shareable)
                self.assertNotIn(str(d), shareable)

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
                        with self.assertRaises(qa.AuthError) as caught:
                            invoke()
                        self.assertEqual(caught.exception.ret, returns[-1])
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
                        with self.assertRaises(qa.AuthError) as caught:
                            guard.execute(send, lambda _: True)
                        self.assertEqual(caught.exception.ret, returns[-1])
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
