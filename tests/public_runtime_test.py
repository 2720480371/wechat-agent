"""Public runtime privacy and crypto checks; no account, device report or network."""
import hashlib
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("public_wire", ROOT / "runtime/wechat39/login/wire39.py")
wire = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wire)


class PublicRuntime(unittest.TestCase):
    def test_saved_identity_is_stable_and_contains_no_hardware_inventory(self):
        spec = importlib.util.spec_from_file_location("device_identity", ROOT / "runtime/device_identity.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {}, clear=True):
            file = Path(directory) / "device.json"
            first = module.configure_identity(file)
            second = module.configure_identity(file)
            self.assertEqual(first, second)
            self.assertEqual(set(first), {"device_id", "device_name", "device_type"})
            self.assertEqual(os.environ["WX39_DEVICE_ID"], first["device_id"])
            file.write_text("{}")
            with self.assertRaises(ValueError):
                module.configure_identity(file)
            self.assertEqual(file.read_text(), "{}")

    def test_new_login_identity_is_not_a_shared_developer_identity(self):
        env = {k: v for k, v in os.environ.items() if k not in ("WX39_DEVICE_ID", "WX39_DEVICE_NAME")}
        code = "import sys;sys.path.insert(0,sys.argv[1]);import wire39;print(wire39.DEVICE_ID);print(wire39.DEVICE_NAME)"
        def identity():
            return subprocess.check_output([sys.executable, "-c", code, str(ROOT / "runtime/wechat39/login")], env=env, text=True).splitlines()
        first, second = identity(), identity()
        self.assertRegex(first[0], r"^W32[0-9a-f]{12}$")
        self.assertNotEqual(first[0], second[0])
        self.assertEqual(first[1], "Wechat-Agent")

    def test_private_explicit_identity_override_remains_supported(self):
        env = {**os.environ, "WX39_DEVICE_ID": "test-only-identity", "WX39_DEVICE_NAME": "test-only-name"}
        code = "import sys;sys.path.insert(0,sys.argv[1]);import wire39;print(wire39.DEVICE_ID,wire39.DEVICE_NAME)"
        self.assertEqual(subprocess.check_output([sys.executable, "-c", code, str(ROOT / "runtime/wechat39/login")], env=env, text=True).strip(), "test-only-identity test-only-name")

    def test_response_decryption_authenticates_the_observed_wire_layout(self):
        client, server = wire.Hybrid(), ec.generate_private_key(ec.SECP256R1())
        public = server.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        key = hashlib.sha256(server.exchange(ec.ECDH(), client.priv.public_key())).digest()[:24]
        transcript, nonce, content = b"test-transcript", b"N" * 12, b"offline protocol test"
        aad = hashlib.sha256(transcript + b"415" + public + b"1").digest()
        sealed = AESGCM(key).encrypt(nonce, zlib.compress(content), aad)
        frame = wire.ld(1, wire.ld(2, public)) + wire.ld(3, sealed[:-16] + nonce + sealed[-16:])
        self.assertEqual(client.decrypt_response(frame, transcript), (content, public))
        with self.assertRaises(InvalidTag):
            client.decrypt_response(frame[:-1] + bytes([frame[-1] ^ 1]), transcript)


if __name__ == "__main__":
    unittest.main()
