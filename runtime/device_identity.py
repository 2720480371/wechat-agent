"""A stable application identity, not an inventory of the user's hardware."""
import json
import os
import platform
import secrets
from pathlib import Path


def configure_identity(file):
    file = Path(file)
    if file.exists():
        identity = json.loads(file.read_text("utf-8"))
        if (not isinstance(identity, dict) or
                any(not isinstance(identity.get(k), str) or not identity[k] or
                    len(identity[k]) > 256 or not identity[k].isascii()
                    for k in ("device_id", "device_name", "device_type"))):
            raise ValueError("Invalid saved login identity; it was not replaced")
    else:
        # Never derive identity from serials, MACs, hostname, user name or disk IDs.
        system = platform.system() or "Windows"
        release = platform.release() or "unknown"
        machine = platform.machine() or "unknown"
        identity = {
            "device_id": os.environ.get("WX39_DEVICE_ID") or "W32" + secrets.token_hex(6),
            "device_name": os.environ.get("WX39_DEVICE_NAME") or "Wechat-Agent-" + secrets.token_hex(3),
            "device_type": os.environ.get("WX39_DEVICE_TYPE") or f"{system} {release} {machine}",
        }
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open("x", encoding="utf-8") as out:
            json.dump(identity, out)
    for key, field in (("WX39_DEVICE_ID", "device_id"), ("WX39_DEVICE_NAME", "device_name"), ("WX39_DEVICE_TYPE", "device_type")):
        os.environ[key] = identity[field]
    return identity
