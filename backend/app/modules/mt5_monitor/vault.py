"""Account- and version-bound envelope encryption with an installation-specific mounted KEK."""

import base64
import json
import os
import stat

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.keywrap import aes_key_unwrap, aes_key_wrap


def load_key(path: str) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid not in {0, os.geteuid()}:
            raise ValueError("Invalid monitor key permissions")
        key = handle.read(33)
    if len(key) != 32:
        raise ValueError("Invalid monitor key")
    return key


def _aad(installation: str, connection: str, version: int, key_id: str) -> bytes:
    return json.dumps(["mt5-investor-v1", installation, connection, version, key_id], separators=(",", ":")).encode()


def seal(password: str, key: bytes, *, installation: str, connection: str, version: int, key_id: str) -> dict:
    dek = AESGCM.generate_key(bit_length=256)
    nonce = os.urandom(12)
    encrypted = AESGCM(dek).encrypt(nonce, password.encode(), _aad(installation, connection, version, key_id))
    return {
        "format": 1,
        "key_id": key_id,
        **{
            name: base64.b64encode(value).decode("ascii")
            for name, value in (("nonce", nonce), ("ciphertext", encrypted), ("wrapped_dek", aes_key_wrap(key, dek)))
        },
    }


def unseal(envelope: dict, key: bytes, *, installation: str, connection: str, version: int) -> bytes:
    if envelope["format"] != 1:
        raise ValueError("Unsupported credential format")
    dek = aes_key_unwrap(key, base64.b64decode(envelope["wrapped_dek"], validate=True))
    return AESGCM(dek).decrypt(
        base64.b64decode(envelope["nonce"], validate=True),
        base64.b64decode(envelope["ciphertext"], validate=True),
        _aad(installation, connection, version, envelope["key_id"]),
    )
