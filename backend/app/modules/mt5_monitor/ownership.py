"""Stage 7 ownership and native admission policy."""

from functools import lru_cache

import jwt
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

NATIVE_KEY_ID = "native-account-gateway"
WSS_KEY_ID = "native-account-wss"
TRUSTED_DEMO_KEY_ID = "native-account-trusted-demo"
TRUSTED_REAL_KEY_ID = "native-account-trusted-real"


@lru_cache(maxsize=8)
def _native_key(native, *other_keys):
    algorithm = jwt.get_algorithm_by_name("EdDSA")
    try:
        key = algorithm.prepare_key(native)
        if not isinstance(key, Ed25519PublicKey):
            return None
        for configured in other_keys:
            if configured:
                other = algorithm.prepare_key(configured)
                if isinstance(other, Ed25519PrivateKey):
                    other = other.public_key()
                if isinstance(other, Ed25519PublicKey) and other.public_bytes_raw() == key.public_bytes_raw():
                    return None
        return key
    except (ValueError, TypeError, UnsupportedAlgorithm, jwt.PyJWTError):
        return None


def native_key(settings):
    if not settings.mt5_monitor_native_assignment_key:
        return None
    return _native_key(
        settings.mt5_monitor_native_assignment_key,
        settings.mt5_monitor_assignment_key,
        settings.mt5_monitor_verifier_key,
    )


def wss_key(settings):
    if not settings.mt5_monitor_native_wss_key or native_key(settings) is None:
        return None
    return _native_key(
        settings.mt5_monitor_native_wss_key,
        settings.mt5_monitor_native_assignment_key,
        settings.mt5_monitor_assignment_key,
        settings.mt5_monitor_verifier_key,
    )


def trusted_demo_key(settings):
    if not settings.mt5_monitor_trusted_demo_enabled or not settings.mt5_monitor_trusted_demo_key:
        return None
    if native_key(settings) is None:
        return None
    return _native_key(
        settings.mt5_monitor_trusted_demo_key,
        settings.mt5_monitor_native_assignment_key,
        settings.mt5_monitor_assignment_key,
        settings.mt5_monitor_verifier_key,
        settings.mt5_monitor_native_wss_key,
    )


def allows_real_observation(settings):
    return (settings.mt5_monitor_native_real_enabled or wss_key(settings) is not None
            or trusted_real_key(settings) is not None)


def trusted_real_key(settings):
    if not settings.mt5_monitor_trusted_real_enabled or not settings.mt5_monitor_trusted_real_key:
        return None
    if native_key(settings) is None:
        return None
    return _native_key(
        settings.mt5_monitor_trusted_real_key,
        settings.mt5_monitor_native_assignment_key,
        settings.mt5_monitor_assignment_key,
        settings.mt5_monitor_verifier_key,
        settings.mt5_monitor_native_wss_key,
        settings.mt5_monitor_trusted_demo_key,
    )


def native_server_modes(settings):
    if native_key(settings) is None:
        return {}
    catalog = {server.strip() for server in settings.mt5_monitor_servers.split(",")}
    return {
        server: mode for server, mode in settings.mt5_monitor_native_server_modes.items()
        if server in catalog and settings.mt5_monitor_companies.get(server)
        and (mode == "DEMO" or allows_real_observation(settings))
    }
